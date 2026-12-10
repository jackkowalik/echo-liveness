# echo-liveness

Acoustic face liveness in the browser. The phone plays a chirp, the microphone records the echo, and the phone's motion sensors measure how the phone itself is moving. The check asks one physical question: did something at face distance move on its own, independently of the phone?

**Demo:** https://jackkowalik.github.io/echo-liveness/ (open it on a phone, turn the volume up)

This is an experiment and has been tested on one person and one phone (iPhone, Safari), and it has not been evaluated against iBeta, ISO/IEC 30107-3 or any other presentation attack detection standard. It is meant as one component of a presentation attack detection stack, mostly relevant to simple 2D attacks, and should not be used as the only liveness check in a real identity flow.

## How the check works

1. **Start** asks for microphone and motion-sensor access.
2. **Run check** counts down, then records 6 seconds while you hold the phone still at selfie distance and move your head toward it and back, 2 to 3 times.
3. During the recording the phone plays a 20 ms linear chirp from 2 to 22 kHz, 20 times a second. The browser's echo cancellation, noise suppression and auto gain are turned off.
4. Each chirp is cross-correlated with what the microphone heard, giving an echo-by-distance profile. The delay of each echo gives its distance; the theoretical resolution with a 20 kHz sweep is under 1 cm.
5. The phase of the echo at each distance is tracked from chirp to chirp, which gives how fast whatever is at that distance moves toward or away from the phone, down to fractions of a millimetre.
6. The accelerometer is converted to phone velocity and regressed out of the echo velocity. What remains is movement the phone's own motion can't explain.

First, a noise check: the echoes at face distance must sit at least 12 dB above the noise floor, measured just before each chirp. Loud broadband noise, like jingling keys, scrambles the echo phase and otherwise reads as independent motion; a recording that fails this returns "Too noisy" instead of a result.

Then three rules decide the result:

| Rule | Measured as | Default | Catches |
|---|---|---|---|
| Something moved on its own | echo motion left after removing phone motion, strongest distances (score, see note) | > 13 | a video on a screen (the face in the video moves, the screen doesn't), a still photo |
| Not explained by the phone | share of the echo movement the accelerometer explains | < 65% | waving the phone at a screen or photo to fake movement |
| At face distance | echo-weighted distance of the independently moving thing | ≥ 19 cm | most printed photos: paper reflects like a mirror and only echoes back strongly when held close |

Note on the first rule: the score is computed from echo phase change in mm/s units, but it is not a true velocity. A 20 kHz sweep gives range cells about 9 mm deep, and a face moving a few centimetres crosses one every couple of chirps, so the phase in a cell scrambles rather than tracking a surface. The score really measures how much the echo near face distance changes in a way the phone's motion can't explain. Phase also wraps above about 140 mm/s (quarter wavelength per chirp at 12 kHz and 20 chirps/s), so very fast head movement isn't measured faithfully.

Processing details: the accelerometer is integrated to velocity in the frequency domain over 0.3 to 3 Hz with soft band edges, and the filter's edge effects are trimmed from both ends of each trace. Searching for the best sensor-to-audio time offset (−150 to +150 ms) was tested and not adopted: it raised the explained share for real faces as much as for attacks. `node test/compare.js runs/<day>/*_hold_*.json` reruns that comparison.

**Movement session** (handheld, 6 s per recording, 8 recordings per type):

| Recording | Result with the three rules |
|---|---|
| Face moving toward the phone and back | 8/8 accepted |
| Video of the face moving, played on a monitor | 8/8 rejected |
| Phone moved toward the monitor to fake it | 7/8 rejected |
| Paper moved toward the phone by hand | 7/8 rejected |
| Face held still (no movement) | 8/8 rejected |

**Noise session** (added after a tester found that jingling keys passed the check):

| Recording | Echo above noise | Result |
|---|---|---|
| Keys jingled about 10 in from the phone | 4 to 6 dB | 6/6 "Too noisy" (all 6 passed as live before the noise check) |
| Keys jingled about 3 ft away, nothing moving near the phone | 6 to 10 dB | 6/6 "Too noisy" |
| Face and hand recordings | 18 to 24 dB | pass the noise check |

None of the 216 earlier recordings fall under the 12 dB cutoff (real faces 20 dB or more), so no earlier result changed.

**Known gap:** a hand, or any object, moved toward the phone and back at face distance in a quiet room is genuine independent motion and can pass (1 of 3 hand recordings did). The check proves something moved independently at face distance, not that it was a face; pairing it with a camera-based face check, or requiring the smooth in-and-out path of a whole head, would close this.

With the thresholds fitted on one round and tested on the other, the first two rules alone separated face from the video attacks in about 88% of recordings.

**What did not work:**

- **Telling a still face from paper or a screen by echo shape.** Handheld, the echo from a face 30 cm away is about 30 dB below the direct sound and sits in clutter from the hand, arm and room. A classifier on echo strength and movement profiles scored about 68% against a 67% "always spoof" baseline on 84 handheld recordings.
- **Empty-room calibration.** Subtracting a recording taken with nothing in front of the phone fails handheld, because the hand within 15 cm of the speaker changes from one tap to the next.
- **Breathing and pulse handheld.** With the phone propped up, the echo phase tracked face motion of 2 to 4 mm against a background stable to 0.3 mm. Handheld, the phone's own movement is 10 to 50 times larger. This matches what SonarGuard2 reports about lip motion being too weak and moving to whole-face motion.

## Camera + echo motion agreement (research mode)

An experiment with the front camera, kept out of the main check. The question: when the camera sees a face move toward the phone, does the echo move at the same moment?

**Method.**

1. During a recording, the front camera runs MediaPipe Face Landmarker in the browser (about 30 fps on the iPhone tested). Each frame is stamped with `performance.now()`, the same clock as the chirp schedule and the motion sensors, plus the frame's capture time from `requestVideoFrameCallback`.
2. Face size per frame is the mean of three rigid landmark spans in pixels: the outer eye corners, the nose bridge to the chin, and the face edges. Rigid spans are used so expressions don't change the size, and three are averaged so a head turn doesn't fake a size change.
3. The log of face size is resampled onto the chirp times (20 per second) and differentiated. The rate of change of log size is the relative approach speed seen by the camera, with no need to know the face's real size or distance.
4. The echo side is the power-weighted echo velocity in the 15 to 50 cm zone, from echo phase change between chirps, **before** the phone's motion is subtracted (the camera also sees phone and face motion combined).
5. Both signals are band-passed to 0.3 to 3 Hz, and their normalised cross-correlation is computed with the camera signal shifted from -50 to +300 ms to absorb the delay between camera capture and audio. The score is the highest positive correlation: approaching on camera must match approaching in the echo.
6. Chirp timing stays fixed, the comparison uses only motion over time (never the face's absolute size against the echo distance), and the decision is a plain threshold, not a trained model.

**Results** (one person, iPhone, 28 recordings, phone handheld):

| Recording | Face seen | Camera-echo correlation | Echo rules alone |
|---|---|---|---|
| Face moving toward the phone and back | 100% | 0.54 to 0.82 | 6/7 accepted |
| Face video on a still monitor | 19 to 100% | 0.29 or less | 3/3 rejected |
| Hand moved toward the phone, no face | 0% | none | 3/3 rejected |
| Phone moved toward a screen showing the face | 79 to 100% | 0.32 to 0.89 | 7/7 rejected (phone explains 59 to 87%) |
| Laptop showing the face, moved toward the phone by hand | 72 to 100% | 0.29 to 0.90 | 1/4 passed |
| Phone handheld at a laptop showing the face, slow hand drift | 100% | 0.88 to 0.95 | 2/4 passed |

**What it adds and what it doesn't.** A real face moving gives camera and echo motion that rise and fall together. The best alignment for faces ranged from -0.05 to +0.3 s (two at the edge of the search window), less consistent than the roughly 0.1 s seen for moved screens, so the window may need widening with more data. A video on a still screen shows a moving face with a flat echo, so the two disagree, and anything with no face in view (a hand, keys, objects) is rejected outright. Combined with the echo rules, this closes the hand and object gap and is the natural check against injected video, where the real room's echo can't follow a fake face. It did **not** reduce the attacks that got through here: all three were a screen showing a face moving physically relative to the phone, and in that case camera and echo genuinely agree. Telling that apart needs a flatness cue, for example motion parallax: a real head moves against a still background, while a moved screen carries the face, the video's background and its bezel together, and a moving phone shifts the whole frame at once.

**Gyroscope.** Adding the gyroscope's rotation rates to the phone-motion regression (option `gyro: true` in `movementFeatures`) caught one of the two slow-drift attacks but also raised the explained share for real faces (one real face then failed), so it is off by default.

`analysis/camera_echo.js` reproduces the correlation from recordings saved by `server.py`.

Other observations: on the iPhone tested, the left audio channel drives the bottom speaker and the right drives the top earpiece, which is much quieter. The near zone (0 to 15 cm) is dominated by reflections from the hand holding the phone.

## Updating the demo

When `app.js`, `dsp.js` or `style.css` change, bump the `?v=` number on their links in `index.html` so browsers don't keep serving a cached copy (GitHub Pages lets browsers cache files for 10 minutes).

## Running it

It's a static page with no build step and no dependencies.

**On a phone:** use the GitHub Pages link above, or any HTTPS host. The microphone needs a secure context.

**On a computer:** serve the folder on localhost. A laptop has no motion sensors, so the check itself needs a phone, but the research tools work.

```sh
python -m http.server 8000
```

**Collecting data from a phone:** `server.py` serves the page and saves every recording the page uploads into `runs/` (git-ignored). Put it behind an HTTPS tunnel so a phone can reach it:

```sh
python server.py
cloudflared tunnel --url http://127.0.0.1:8000
```

The page only uploads when it is served by `server.py`; on GitHub Pages nothing leaves the phone.

**Tests:**

```sh
node test/simulate.js                  # synthetic echoes: flat reflector vs face-like cluster
node test/movement.js runs/<day>/*.json  # run the in-page check on saved recordings
```

## Research tools

Collapsed at the bottom of the page:

- **Calibrate / Measure / Live:** the original range-profile experiment, with an echo profile plot and a live waterfall.
- **Hold 10 s:** a continuous chirp train with motion-sensor data, for offline analysis.
- **Speaker:** play the chirp from both speakers, the left or right channel only, or alternate between them.
- **Dataset session:** guided recordings that cycle through targets in rounds, so slow drift doesn't line up with one class.
- **Save JSON:** the raw recording, profiles, parameters and motion data of the last run.
- **Camera (face landmarks):** turns on the front camera and logs MediaPipe face landmarks during recordings, for the camera-echo experiment above. Frames are processed on the phone; nothing is uploaded unless the page is served by `server.py`. The MediaPipe library and model load from jsDelivr and Google's model storage.

`analysis/` holds the Python scripts used for the results above. They are exploratory and read the recordings saved by `server.py`; `move3.py` is the analysis behind the current check.

## Roadmap

- **Data from more people and devices**, including Android, and attacks designed to beat the current rules: stiffer cards held steadily at face distance, tablets moved on a stand, curved prints.
- **A better phone-motion measure** that still passes when the user's hand moves along with their head.
- **Flat-versus-3D cue from the camera** (motion parallax between the face and its surroundings), to catch a screen showing a face moved at face distance.
- **Shape from two speakers.** Alternating the top and bottom speakers gives two views of the face from different heights.
- **Echo-phase micro-motion on still devices** (laptops, desktops), where breathing is visible.
- **Native mobile app** with direct access to individual microphones and speakers.

## Prior work

- B. Zhou, J. Lohokare, R. Gao and F. Ye, "EchoPrint: Two-factor Authentication using Acoustics and Vision on Smartphones," MobiCom 2018.
- C. Kong, K. Zheng, S. Wang, A. Rocha and H. Li, "Beyond the Pixel World: A Novel Acoustic-based Face Anti-Spoofing System for Smartphones," IEEE TIFS 2022 (Echo-FAS). PyTorch code at github.com/ChenqiKONG/EchoFAS.
- D. Zhang et al., "SonarGuard: Ultrasonic Face Liveness Detection on Mobile Devices," IEEE TCSVT 2023.
- M. Zhou et al., "Securing Face Liveness Detection on Mobile Devices Using Unforgeable Lip Motion Patterns," IEEE TMC 2024 (FaceLip).
- X. Zhang et al., "SonarGuard2: Ultrasonic Face Liveness Detection Based on Adaptive Doppler Effect Feature Extraction," Interspeech 2025.
- W. Wang, A. X. Liu and K. Sun, "Device-free Gesture Tracking Using Acoustic Signals" (LLAP), MobiCom 2016, for phase-based motion tracking with phones.

This project is an independent implementation.

## Contributing

Issues and pull requests are welcome, especially results from devices and people that haven't been tested. Include the device, browser and OS version. **Save JSON** gives a file with the recording, parameters and motion data, but note that it is a raw audio recording of the room at that time.

## License

MIT
