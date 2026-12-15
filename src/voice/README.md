# Voice Integration (`src/voice/`)

Local Arabic and mixed Arabic/English speech-to-text (STT) pipeline:

- `transcribe.mjs`: Converts recorded browser audio (`webm`/`ogg`/`mp4`/`wav`) to 16 kHz mono PCM WAV via `ffmpeg`, unloads active Ollama models to stay within RAM budgets, and transcribes speech locally using `whisper-cli` (`ggml-medium-q5_0.bin` by default).

## Configuration

| Variable | Description |
| :--- | :--- |
| `WHISPER_BIN` | Path to `whisper-cli` executable |
| `WHISPER_MODEL` | Path to quantized GGML Whisper model (`.bin`) |
