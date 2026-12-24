# Voice calls

You can talk with the tutor instead of typing. A voice call uses [ElevenLabs](https://elevenlabs.io): your speech is turned into text and sent to the tutor, and the tutor's reply is read aloud.

## Set up

You need an ElevenLabs account and an API key with **Speech to Text** and **Text to Speech** access. Add **Voices** read access too if you want to pick a voice; without it calls use the default one. Calls count against your ElevenLabs quota.

The first time, the page asks for the key. metalearn checks it with ElevenLabs and saves it in your operating system's secure storage (the macOS Keychain, or the Secret Service on Linux), never in a file. On a system without one, the key is only kept until metalearn stops. The key stays on the server: the page gets a single-use token for each connection. To replace or remove it, press **Change key** during a call.

## Make a call

Open a course's chat and press **Call** next to the message box (it appears once the placement quiz has started). Allow the browser to use the microphone, then talk. The bar above the message box shows what is happening, the words not sent yet, and has the voice picker, **Mute**, **Sounds** and **End**.

- The tutor keeps to one idea at a time, in short sentences, and pauses between the introduction, the question and its choices. Questions still appear as widgets in the chat.
- Missed something? Ask the tutor to repeat it or to put it more simply.
- Answer a question aloud or on screen. Code, terminal, exam and matching questions are answered on screen.
- When you answer aloud, the question's card shows the transcript of what you said, and keeps it once the tutor has marked it.
- What you say may be transcribed wrongly. The tutor doesn't count spelling against you, and asks when a transcript is unclear.
- Talk over the tutor, or press **Skip**, to stop it speaking.
- The tutor doesn't talk over you: what it has to say waits while you speak.
- The chat follows what is being read aloud, moving down through a long question or reply, and otherwise stays at the newest message. Scroll or type yourself and it stays where you are until the tutor starts reading something else or you send an answer.
- Headphones help: they keep the tutor's voice out of your microphone.

The browser only gives a page the microphone on `localhost` or over HTTPS. The URL metalearn prints and the [remote access](./remote-access) URL both qualify.

Calls are on by default; start metalearn with `--no-voice` to turn them off. In an [embedded](./embedding#voice-calls) metalearn they are off unless the host enables them.

## Sounds

Short sounds say what the call is doing, so you can follow it without looking at the screen:

| Sound | Meaning |
| --- | --- |
| Two rising notes | The call is connected, or connected again. |
| One short, high blip | What you said was sent. |
| A very soft, low pulse, every few seconds | The tutor is still thinking. |
| A two-note chime | Your turn. |
| A low pair, falling | The microphone is muted. You also hear it when your turn comes while muted. |
| A low pair, rising | The microphone is on again. |
| The same low note repeated | The connection for transcription dropped and is being restored. |
| A low, clashing double tone, falling | Something went wrong; the bar says what. |
| Two falling notes | The call ended. |

While the tutor speaks, its voice is the signal. To turn the sounds off, press **Sounds** in the call bar; the browser remembers your choice.

## When your words are sent

The call sends what you said after about a second and a quarter of silence when it ends a sentence, after about two seconds when it doesn't or when you were hesitating (an "uh" or "um" along the way), and after about four if you seem to have stopped mid-sentence (on a comma, "and", "because", "um" and the like). To skip the wait, press **Send now**.

Carry on talking before the tutor answers and it starts over with your whole answer: what you had said is sent again, together with the rest, as one message, which the transcript lists once. Once the tutor has spoken or shown something, or while it is busy with something else (marking an answer you sent from the screen, say), what you say next is a new message.

While you talk, or your words are not sent yet, the tutor holds back what it has to say. Once they are sent, it replies to them instead, and asks again any question you didn't get to hear. If what it heard was only noise, it goes on where it was.

Words count for the question you were answering: the last one you had heard when you began to speak, even if the tutor has moved on by the time they arrive. It may then correct the mark it gave that question.

## Transcript

What you say doesn't appear as chat messages. It is listed, with the time, in the **Voice call transcript** block above the call bar. The block opens when a call starts and collapses when it ends; you can open or close it at any time. During a call it moves to each new line, even if you had scrolled up. It stays with the chat after the call and after a reload. While a closed-book test is open, it shows only what you said since the test appeared.

## Privacy

During a call, your microphone audio goes from the browser to ElevenLabs, and the text read aloud goes to ElevenLabs through the metalearn server. Outside a call nothing is sent to it, apart from checking a key you enter and listing voices.
