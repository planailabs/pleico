// Speech to text for any page: records, cuts at pauses, and hands on the text while the user goes on
// speaking. It draws nothing. The audio stays in this page's memory until its text is there; it is sent
// to pleico, which passes it to the engine chosen in the settings, and is kept nowhere.
//
//   import { microphone, speechSetup } from "./speech.js";
//
//   const { ready, why } = await speechSetup();   Is an engine set up? If not, lead to #/settings/speech.
//
//   const mic = microphone({ onText, onState, onLevel });      all three may be left out
//     onText(piece, mic)   the text of the next piece, in the order it was spoken; never empty
//     onState(mic)         something below has changed, except `level`
//     onLevel(level, mic)  about ten times a second while it listens
//
//   await mic.start()   Asks for the microphone and listens. True once it does. False if it can't: then the
//                       state is "failed" and `problem` says why. Goes on after an earlier stop.
//   await mic.stop()    Lets go of the microphone and sends the last piece at once. Resolves when all that was
//                       said is transcribed, or when that failed.
//   mic.retry()         Tries again after a failure: first the piece that failed, then those after it.
//   mic.clear()         Stops, and forgets the text and the audio that waits. Back to "idle".
//
//   mic.state     "idle"          not listening, and nothing waits
//                 "listening"     hears the user; earlier pieces may be on their way
//                 "transcribing"  no longer listening, but text is still to come
//                 "failed"        no longer listening, and `problem` says what went wrong
//   mic.level     0 to 1, how loud it is right now; 0 when it doesn't listen
//   mic.text      all text since the start or the last clear(), pieces joined by a space
//   mic.problem   what went wrong, for the user to read, or "". It may be set while "listening": the user can
//                 go on, nothing is lost, and the next piece tries again by itself, or retry() at once
//   mic.waiting   seconds of audio that have no text yet; what clear() would lose
//
// It goes on listening if the element that started it leaves the page: whoever uses it calls stop() then.
