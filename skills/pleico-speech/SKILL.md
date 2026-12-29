---
name: pleico-speech
description: Dictating prompts in pleico - the engines for speech to text (whisper.cpp, a server elsewhere, DeepSeek), models, the microphone in the browser, and what happens to the audio.
---

# Speech to text

The text boxes for prompts (a task's message, a new task, the quick prompt) have a button **Dictate**. The text goes in where the cursor is, piece by piece at each pause, while the user goes on speaking. It can be changed, and is never sent by itself. Tasks have no tool for this; it is the user's.

## Engines

Only the user chooses one, under Speech to text in the settings or on the command line:

```sh
pleico speech show                                # the engine, whether it can work, and the models
pleico speech download small                      # waits until it is there
pleico speech use whisper --model small
pleico speech use server --url http://box.lan:8080
pleico speech use server --url https://example.com/v1/audio/transcriptions --model whisper-1 --key
pleico speech use deepseek --key                  # the key is typed without echo, or read from standard input
pleico speech use off
```

- **whisper** runs `whisper-server` of whisper.cpp on pleico's computer, and the audio stays there. It has to be on pleico's `PATH` (`whisper-cpp` in Nix and Homebrew); restart pleico after installing it. It starts with the first piece, which therefore takes longer, and ends after ten minutes without one. `tiny` and `base` are fast and make mistakes, `small` is a good start without a graphics card, `large-v3-turbo` is nearly the best. The language is detected.
- **server** is a whisper-server elsewhere, by its address, or an OpenAI-compatible one, by its whole address with `/audio/transcriptions` at the end. Plain http is only for the user's own network. A new address forgets the key.
- **deepseek** costs $0.116 an hour by its price list, each piece rounded up to a second. `DEEPSEEK_API_KEY` is used if no key was entered. The settings show how much was heard.

## The audio

It is only kept in memory, by the page until its text is there and by pleico while it is on its way, and goes nowhere but to the chosen engine.

## If it doesn't work

- **The browser gives no microphone:** it only does for pages with https, or on localhost. A proxy that sends `Permissions-Policy` has to allow `microphone=(self)`.
- **A piece failed:** the words are kept. "Try again" sends them again, and so does the next piece. "Drop the recording" forgets them. Closing the page loses them; the browser asks first.
- **"Nothing was heard":** another microphone is chosen in the browser, or it is muted. While it listens, a bar shows the level.
- **Too slow:** a smaller model, or an engine elsewhere.
