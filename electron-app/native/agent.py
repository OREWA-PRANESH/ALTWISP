"""Headless Windows dictation worker for the Electron shell."""
import json, logging, os, sys, threading, time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import asdict, replace, fields
from pathlib import Path
import keyboard
from dotenv import load_dotenv
from audio_manager import AudioManager
from cloud import describe_error
from config import Settings, SettingsStore, validate_settings, app_data_dir, application_dir
from llm_processor import TextProcessor
from storage import Storage
from transcriber import Transcriber
from typer import Typer
from hotkey import WindowsHotkeyConnection

_env_files = [app_data_dir() / '.env']
if getattr(sys, 'frozen', False):
    # In an installed build the worker lives under resources/native, while
    # users commonly put .env beside the app or under resources. Support all
    # of those locations (without ever bundling a user's key).
    _worker_dir = application_dir()
    _env_files.extend([
        _worker_dir / '.env',
        _worker_dir.parent / '.env',
        _worker_dir.parent.parent / '.env',
    ])
else:
    _env_files.extend([
        Path(__file__).resolve().parents[1] / '.env',
        Path(__file__).resolve().parents[2] / '.env',
    ])
# AppData is the canonical user location; development project files remain
# supported for local testing without ever being bundled into a release.
for _env_file in _env_files:
    load_dotenv(_env_file)
logging.basicConfig(stream=sys.stderr,level=logging.WARNING)

class Agent:
    def __init__(self):
        self.lock=threading.RLock(); self.settings_store=SettingsStore(); self.settings=self.settings_store.load(); self.storage=Storage(); self.audio=AudioManager(max_seconds=self.settings.max_recording_seconds,input_device=self.settings.input_device); self.typer=Typer(); self.state='idle'; self.target=None; self.pending=None; self.closed=False; self.worker=ThreadPoolExecutor(max_workers=1,thread_name_prefix='dictation'); self.configure(); self.audio.on_volume_change=self.volume; self.audio.on_max_duration=self.stop
        self.capture_cancelled=threading.Event()
        self.start_failed=False
    def emit(self,**message):
        with self.lock: sys.stdout.write(json.dumps(message,ensure_ascii=True)+'\n'); sys.stdout.flush()
    def configure(self):
        if not hasattr(self,'transcriber') or self.transcriber.backend!=self.settings.transcription_backend or (self.settings.transcription_backend=='local' and self.transcriber.local_model!=self.settings.local_model):
            self.transcriber=Transcriber(self.settings.transcription_backend,self.settings.local_model,self.settings.language)
        else:
            self.transcriber.language=self.settings.language
            self.transcriber.local_model=self.settings.local_model
        if not hasattr(self,'processor'):self.processor=TextProcessor(self.storage)
        self.processor.polish_enabled=self.settings.polish_enabled and self.settings.transcription_backend=='groq'
        self.processor.style=self.settings.style
    def volume(self,value): self.emit(type='volume',value=min(1,max(0,(float(value)-45)/2200)))
    def set_state(self,value,message=''):
        with self.lock:
            if self.closed:return
            self.state=value
            self.emit(type='state',value=value,message=message)
    def toggle(self):
        with self.lock:
            if self.state in {'starting','listening'}:return self.stop()
            if self.state=='idle':return self.start()
            return False
    def start(self):
        with self.lock:
            if self.closed or self.state!='idle':return False
            try:self.target=self.typer.foreground_window()
            except Exception as exc:
                self.emit(type='error',title='Could not identify target window',message=describe_error(exc)); return False
            if self.pending:
                try:os.remove(self.pending[0])
                except OSError:pass
                self.pending=None
            self.start_failed=False
            self.capture_cancelled.clear()
            self.set_state('starting','Opening microphone…')
            self.worker.submit(self._start)
            return True
    def _start(self):
        with self.lock:
            if self.closed or self.state!='starting':return
        try:
            self.audio.start_recording(self.capture_cancelled)
        except Exception as exc:
            with self.lock:
                if self.closed:return
                self.start_failed=True
                self.emit(type='error',title='Microphone unavailable',message=describe_error(exc))
                if self.state=='starting':self.set_state('idle','Microphone unavailable')
            return
        with self.lock:
            if self.state=='starting':self.set_state('listening','Listening')
            else:self.audio.pause()
    def stop(self):
        with self.lock:
            if self.closed or self.state not in {'starting','listening'}:return False
            opening=self.state=='starting'
            self.capture_cancelled.set()
            self.audio.pause()
            self.set_state('processing','Finishing microphone capture…' if opening else 'Transcribing…')
            self.worker.submit(self._finish,opening)
            return True
    def _finish(self,opening=False):
        path=None
        try:
            if opening and self.start_failed:
                self.set_state('idle','Microphone unavailable')
                return
            path,duration=self.audio.stop_recording()
            if not path:
                if opening:
                    self.set_state('idle','Recording stopped before audio arrived')
                    return
                self.set_state('idle','No microphone audio captured')
                self.emit(type='error',title='Microphone is silent',message='No input samples were captured. Choose and test the microphone in Settings.')
                return
            if self.audio.peak_rms < 45:
                self.set_state('idle','Input is nearly silent')
                self.emit(type='error',title='Microphone input is too quiet',message='Choose and test the microphone in Settings, then check its input volume and mute state.')
                return
            raw=self.transcriber.transcribe(path)
            if self.closed:return
            if not raw:self.set_state('idle','No speech recognized');return
            if self.processor.polish_enabled:self.set_state('processing','Polishing text…')
            text=self.processor.process_text(raw) or raw
            if self.closed:return
            self.save_transcript(raw,text,duration)
            paste_message=''
            self.set_state('processing','Inserting text…')
            try:pasted=self.typer.inject_text(text,target_window=self.target)
            except Exception:
                pasted=False;paste_message='Automatic paste failed. Your transcript is ready to copy from Home.'
            self.emit(message=paste_message,type='result',text=text,pasted=bool(pasted)); self.set_state('idle','Text inserted' if pasted else 'Text ready in dashboard')
        except Exception as exc:
            if self.closed:return
            self.pending=(path,duration if 'duration' in locals() else 0) if path else None; self.set_state('idle','Dictation failed'); self.emit(type='error',title='Dictation failed',message=describe_error(exc),retry=bool(path))
        finally:
            if path and (not self.pending or self.pending[0]!=path):
                try:os.remove(path)
                except OSError:pass
    def save_transcript(self,raw,text,duration):
        if not self.settings.save_history:return
        try:self.storage.add_history(raw,text,duration)
        except Exception as exc:
            self.emit(type='error',title='Could not save history',message=describe_error(exc))
    def snapshot(self):
        return {'settings':asdict(self.settings),'stats':self.storage.stats(),'history':self.storage.recent_history(80),'dictionary':self.storage.list_entries('dictionary'),'snippets':self.storage.list_entries('snippets'),'pendingRecording':bool(self.pending),'state':self.state}
    def command(self,name,payload):
        if name=='toggle':
            if not self.toggle():
                raise RuntimeError('Dictation could not start or stop. Check the current status in the dashboard.')
            return {'state':self.state}
        if name=='snapshot':return self.snapshot()
        if name=='saveSettings':
            with self.lock:
                if self.state!='idle':raise RuntimeError('Wait for dictation or microphone testing to finish before changing settings')
                allowed={k:v for k,v in payload.items() if k in {field.name for field in fields(Settings)}}
                updated=validate_settings(replace(self.settings,**allowed))
                self.settings_store.save(updated);self.settings=updated
                self.audio.input_device=updated.input_device;self.audio.max_seconds=updated.max_recording_seconds
                self.configure()
            return self.snapshot()
        if name=='listMicrophones':
            import sounddevice as sd
            hostapis=sd.query_hostapis()
            default_id=sd.default.device[0]
            return {'default':default_id,'devices':[{'id':i,'name':device['name'],'hostapi':hostapis[device['hostapi']]['name']} for i,device in enumerate(sd.query_devices()) if device['max_input_channels']>0]}
        if name=='upsertDictionary':self.storage.upsert_dictionary(payload['spoken'],payload['replacement']);return self.snapshot()
        if name=='upsertSnippet':self.storage.upsert_snippet(payload['trigger'],payload['expansion']);return self.snapshot()
        if name=='deleteEntry':self.storage.delete_entry(payload['table'],int(payload['id']));return self.snapshot()
        if name=='clearHistory':self.storage.delete_history();return self.snapshot()
        if name=='discardRecording':
            with self.lock:
                pending,self.pending=self.pending,None
            if pending:
                try:os.remove(pending[0])
                except OSError:pass
            return self.snapshot()
        if name=='testMicrophone':
            with self.lock:
                if self.state!='idle':raise RuntimeError('Stop dictation before testing the microphone')
                self.set_state('testing','Testing microphone…')
            try:
                import numpy as np
                import sounddevice as sd
                selected=payload.get('input_device',self.audio.input_device)
                if selected is not None and (type(selected) is not int or selected<0):raise ValueError('Choose a valid microphone')
                device=sd.query_devices(selected,kind='input')
                sample=sd.rec(32000,samplerate=16000,channels=1,dtype='int16',device=selected)
                sd.wait()
                rms=float(np.sqrt(np.mean(sample.astype(np.float32)**2)))
                return {'device':device['name'],'level':min(1,max(0,(rms-45)/2200)),'rms':round(rms)}
            finally:self.set_state('idle','Microphone test complete')
        if name=='retry':
            with self.lock:
                if self.state!='idle':raise RuntimeError('Wait for the current recording to finish')
                if not self.pending:raise RuntimeError('No recording is available to retry')
                path,duration=self.pending;self.pending=None
                self.set_state('processing','Retrying…')
                self.worker.submit(self._retry,path,duration)
                return {'state':self.state}
        raise ValueError('Unknown worker command')
    def _retry(self,path,duration):
        try:
            raw=self.transcriber.transcribe(path)
            if self.closed:
                try:os.remove(path)
                except OSError:pass
                return
            if not raw:
                self.set_state('idle','No speech recognized')
                try:os.remove(path)
                except OSError:pass
                return
            if self.processor.polish_enabled:self.set_state('processing','Polishing text…')
            text=self.processor.process_text(raw) or raw
            if self.closed:
                try:os.remove(path)
                except OSError:pass
                return
            self.save_transcript(raw,text,duration)
            self.emit(type='result',text=text,pasted=False);self.set_state('idle','Text ready in dashboard')
        except Exception as exc:
            if self.closed:
                try:os.remove(path)
                except OSError:pass
                return
            self.pending=(path,duration);self.set_state('idle','Retry failed');self.emit(type='error',title='Retry failed',message=describe_error(exc),retry=True);return
        try:os.remove(path)
        except OSError:pass
    def close(self):
        with self.lock:
            if self.closed:return
            self.closed=True; self.state='closed'
            self.capture_cancelled.set()
        try:self.audio.close()
        finally:
            self.worker.shutdown(wait=False)
            if self.pending:
                try:os.remove(self.pending[0])
                except OSError:pass
                self.pending=None


def main():
    agent=Agent()
    hotkey=WindowsHotkeyConnection(keyboard,agent.toggle)
    with agent.lock:
        try:
            hotkey.start()
            agent.emit(type='hotkey',value='ready',message='Ctrl + Windows connected')
            agent.set_state('idle','Ready when you are')
        except Exception as exc:
            agent.emit(type='hotkey',value='error',message=describe_error(exc))
            agent.set_state('idle','Hotkey unavailable; use the tray control')
    for line in sys.stdin:
        msg={}
        try:
            msg=json.loads(line)
            if not isinstance(msg,dict) or not isinstance(msg.get('payload') or {},dict):raise ValueError('Invalid worker command')
            name=msg.get('name','');
            if name=='quit':break
            data=agent.command(name,msg.get('payload') or {}); agent.emit(replyTo=msg.get('id'),ok=True,data=data)
        except Exception as exc:agent.emit(replyTo=msg.get('id') if isinstance(msg,dict) else None,ok=False,error=describe_error(exc))
    hotkey.close()
    agent.close()


if __name__ == "__main__":
    main()
