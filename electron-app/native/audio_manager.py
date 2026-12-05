import logging
import os
import tempfile
import threading
import time
import wave

import numpy as np
import sounddevice as sd


class AudioManager:
    def __init__(self, sample_rate=16000, max_seconds=300, input_device=None):
        self.sample_rate = sample_rate
        self.max_seconds = max_seconds
        self.input_device = input_device
        self.recording = False
        self.audio_data = []
        self.stream = None
        self.on_volume_change = None
        self.on_max_duration = None
        self.sample_count = 0
        self._max_duration_notified = False
        self._last_volume_emit = 0.0
        self.peak_rms = 0.0
        self._lock = threading.Lock()
        self._stream_lock = threading.Lock()

    def start_recording(self, cancelled=None):
        with self._stream_lock:
            with self._lock:
                if cancelled and cancelled.is_set():
                    return False
                if self.stream:
                    return self.recording
                self.audio_data = []
                self.sample_count = 0
                self._max_duration_notified = False
                self._last_volume_emit = 0.0
                self.peak_rms = 0.0
                self.recording = True
            stream = None
            try:
                stream = sd.InputStream(device=self.input_device, samplerate=self.sample_rate, channels=1, dtype="int16", blocksize=320, callback=self._audio_callback)
                with self._lock:
                    opening = self.recording
                if not opening:
                    stream.close()
                    return False
                stream.start()
                self.stream = stream
                return True
            except Exception:
                self.pause()
                if stream:
                    try:
                        stream.close()
                    except Exception:
                        pass
                raise

    def pause(self):
        with self._lock:
            self.recording = False

    def _audio_callback(self, indata, frames, callback_time, status):
        del callback_time
        if status:
            logging.warning("Audio status: %s", status)
        rms = float(np.sqrt(np.mean(indata.astype(np.float32) ** 2)))
        with self._lock:
            if not self.recording:
                return
            self.audio_data.append(indata.copy())
            self.sample_count += frames
            self.peak_rms = max(self.peak_rms, rms)
            now = time.monotonic()
            callback = self.on_volume_change if now - self._last_volume_emit >= 0.05 else None
            if callback:
                self._last_volume_emit = now
            reached_max = self.sample_count >= self.sample_rate * self.max_seconds and not self._max_duration_notified
            if reached_max:
                self._max_duration_notified = True
                self.recording = False
        if callback:
            callback(rms)
        if reached_max and self.on_max_duration:
            self.on_max_duration()

    def _close_stream(self):
        stream, self.stream = self.stream, None
        if stream:
            try:
                stream.stop()
            finally:
                stream.close()

    def stop_recording(self):
        with self._stream_lock:
            with self._lock:
                self.recording = False
                duration = self.sample_count / self.sample_rate
                chunks, self.audio_data = self.audio_data, []
                self.sample_count = 0
            self._close_stream()
        if not chunks:
            return None, duration
        audio = np.concatenate(chunks, axis=0)
        if not np.any(audio):
            return None, duration
        file_descriptor, path = tempfile.mkstemp(prefix="altwisp_", suffix=".wav")
        os.close(file_descriptor)
        try:
            with wave.open(path, "wb") as wav:
                wav.setnchannels(1)
                wav.setsampwidth(2)
                wav.setframerate(self.sample_rate)
                wav.writeframes(audio.astype('<i2', copy=False).tobytes())
            return path, duration
        except Exception:
            try:
                os.remove(path)
            except OSError:
                pass
            raise

    def close(self):
        self.pause()
        with self._stream_lock:
            with self._lock:
                self.audio_data = []
                self.sample_count = 0
            self._close_stream()
