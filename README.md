# echo-liveness

Acoustic face liveness detection in the browser. The speaker plays a chirp, the microphone records the echo, and the shape of the echo separates a real face from a flat spoof such as a printed photo or a screen.

This project has not been tested against iBeta, ISO/IEC 30107-3, or any other presentation attack detection standard. Don't use it as the only liveness check in a real identity flow.

**Status:** step 1, the range profile. The page plays the chirp, records it, and plots echo strength by distance so you can check the physics works on your hardware before anything else is built.

## How it works

1. The page plays a linear sweep from about 2 kHz to 22 kHz. The audible part is intentional, since the wide band is what gives the depth resolution.
2. The microphone records during playback with echo cancellation, noise suppression and auto gain turned off.
3. The recording is cross-correlated with the chirp. The strongest peak is the direct sound from speaker to mic, and every later peak is a reflection whose delay gives its distance. A face 30 cm away returns its echo about 1.75 ms after the direct sound.
4. Each chirp's profile is lined up on its direct-path peak and divided by it, which removes gain and phase differences between runs.
5. A calibration run taken with nothing in front of the device is subtracted, removing the direct sound and static reflections from the desk and walls.
6. A flat surface returns one narrow peak. A face returns a wider profile with several peaks, because the nose, cheeks, forehead and chin sit at different depths.

### Resolution

Depth resolution is roughly the speed of sound divided by twice the chirp bandwidth.

| Sweep | Bandwidth | Approx. resolution |
|---|---|---|
| 18 to 22 kHz (near-ultrasonic) | 4 kHz | 4.3 cm |
| 18 to 24 kHz | 6 kHz | 2.9 cm |
| 2 to 24 kHz (audible plus near-ultrasonic) | 22 kHz | 0.8 cm |

These are theoretical numbers. Most phone and laptop speakers and microphones lose sensitivity well before 24 kHz, and browsers usually record at 48 kHz, which caps the usable band at 24 kHz. The calibration step measures what your hardware actually plays and records and reports the resolution you really get.

With one speaker and one microphone you get a depth profile, not an image of the face. More shape information comes from movement (see the roadmap).

## Demo

1. Open the page and press **Enable mic**. Check the "mic settings" panel: echo cancellation, noise suppression and auto gain should all say `false`.
2. Press **Calibrate** with nothing in front of the device.
3. Hold a piece of paper about 30 cm from the device and press **Measure**. The echo profile shows one sharp spike and the result turns red.
4. Put your face in the same spot and press **Measure**. The profile spreads out and the result turns green.
5. Press **Live** and move the paper toward and away from the device. The peak should follow it, and the waterfall shows the movement over time.

The echo profile is drawn as dots, one per depth cell, sized by echo strength, so you can see why it made the call it did. **Save JSON** downloads the raw recording, calibration and profile for offline analysis.

Notes on distances: the distance axis assumes the speaker and mic are in the same place. On laptops they can be 10 to 30 cm apart, which shifts every distance; set the spacing in Settings to correct it. Moving people or objects behind the target after calibration also show up as echoes.

## Running it

It's a static page with no build step and no dependencies.

**On a computer:** serve the folder on localhost, since the mic needs a secure context.

```sh
python -m http.server 8000
# open http://localhost:8000
```

**On a phone:** the page has to be on HTTPS. The repo is set up for GitHub Pages: Settings, Pages, deploy from the `main` branch, root folder. The page is then at `https://<user>.github.io/echo-liveness/`.

**Offline test of the signal processing:**

```sh
node test/simulate.js
```

This builds synthetic recordings of a flat reflector and a face-like cluster of reflections and checks that the metrics tell them apart.

## Browser requirements

- A browser with the Web Audio API, AudioWorklet and `getUserMedia` (recent Chrome, Edge, Firefox or Safari).
- HTTPS or `localhost`, since microphone access requires a secure context.
- The audio constraints below. If the browser ignores them, results will be poor.

```js
navigator.mediaDevices.getUserMedia({
  audio: {
    echoCancellation: false,
    noiseSuppression: false,
    autoGainControl: false,
    sampleRate: 48000,
    channelCount: 1
  }
});
```

Phones generally expose a single microphone stream to the browser and choose which physical mic it comes from. Some Android devices in Chrome will return two channels if you request `channelCount: 2`. iOS Safari is effectively mono.

## Roadmap

- **Echo-phase micro-motion.** The phase of the echo at the face's distance moves with sub-millimetre motion: breathing, pulse, blinks, talking. A live face shows it in several depth cells at once. A photo, screen or mannequin either doesn't move or moves as one rigid piece. This is the layer meant to catch 3D spoofs that echo shape alone can't.
- **Motion sensors.** Read the gyroscope and accelerometer through the DeviceMotion API. Use them to subtract the phone's own shake from the micro-motion signal, and as an anti-injection check: when the phone moves, the echo has to change the way the sensors say it should, which a faked audio feed doesn't know.
- **Server-issued chirp challenge.** When a check starts, the backend sends a random pattern of frequency hops and timing. The client plays that pattern and the backend verifies the echo contains it, so a recording made earlier can't pass.
- **Camera fusion.** Estimate face distance from the video (face size in the frame) and compare it against the echo delay. If the two disagree, one of the streams was probably injected.
- **Head-turn Doppler.** As a real face turns, different parts of it move at different speeds and shift the echo frequency by different amounts. A flat spoof moves as one piece.
- **Movement-based shape.** Combine echo profiles from several angles while the user turns their head or moves the device to build a rough 3D outline.
- **Native mobile app.** Direct access to both the top and bottom microphones for direction as well as distance.
- **Dataset.** Paired recordings of real faces against printed photos, screens and masks across different devices. Acoustic data has to be captured live, so existing face image datasets can't be reused.

## Prior work

- B. Zhou, J. Lohokare, R. Gao and F. Ye, "EchoPrint: Two-factor Authentication using Acoustics and Vision on Smartphones," MobiCom 2018.
- C. Kong, K. Zheng, S. Wang, A. Rocha and H. Li, "Beyond the Pixel World: A Novel Acoustic-based Face Anti-Spoofing System for Smartphones," IEEE TIFS 2022 (Echo-FAS). PyTorch code at github.com/ChenqiKONG/EchoFAS.
- M. Zhou et al., "Securing Face Liveness Detection on Mobile Devices Using Unforgeable Lip Motion Patterns," IEEE TMC 2024 (FaceLip).
- X. Zhang et al., "SonarGuard2: Ultrasonic Face Liveness Detection Based on Adaptive Doppler Effect Feature Extraction," Interspeech 2025.

This project is an independent implementation and is not affiliated with any vendor.

## Contributing

Issues and pull requests are welcome, especially recordings from devices that haven't been tested yet. When reporting results, include the device, browser, OS version and the measured frequency response from the calibration step. The **Save JSON** button gives you a file with all of that.

## License

MIT
