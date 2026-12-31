# T-744 pose stream: receiver stub and message format

The phone page (https://connortrue.github.io/t744-workroom-tag-tracker/) detects
the workroom square tag, locks on it, estimates the phone pose, and sends a
small JSON message for each processed camera frame (about 11 per second) to a
receiver URL entered on the page.

The engine side is the viewer page
(https://connortrue.github.io/t744-workroom-tag-tracker/viewer/). It reads the
same messages from the same receiver and moves a small workroom scene (tag card
on the wall, shelf with three boxes) with the phone pose: turn the phone and
the view turns, tilt it and the world tips, move closer and the boxes grow.
The viewer shows the pose numbers in a live readout.

## Transport: one JSON message per HTTPS POST

- Method: `POST`, `Content-Type: application/json`, CORS preflight `OPTIONS`
  answered by the receiver.
- URL: whatever is typed in the RECEIVER URL field on the page. A bare host URL
  gets `/t744/pose` added. The URL is kept in phone local storage and also
  accepted as `?recv=https://host/t744/pose`.
- One message per POST. The page skips a POST when the previous one is still in
  flight, so a slow link never builds a backlog; it always sends the newest pose.
- Receiver answers `200 {"ok":true,"seq":N}`. Other status codes show as a send
  error on the page.

Why HTTPS POST of JSON, and not WebSocket or WebRTC:

- The page is served over HTTPS from GitHub Pages, so the browser blocks
  `http://` and `ws://` receivers as mixed content. A receiver behind any free
  TLS front (Tailscale Funnel, Cloudflare quick tunnel) gets `https://` and
  `wss://`; with HTTP POST the receiver is a plain HTTP server and needs no
  WebSocket or WebRTC code.
- Plain HTTP request and response is the same pattern the engine host already
  uses (`workroom_host.gd` in the revvl repo is a small `TCPServer` HTTP
  server), so the same code path works in a browser engine, a Node process and
  later Godot.
- No account, no paid service, no extra library on the phone.

### Expose the receiver over HTTPS (Tailscale Funnel, no spend)

The engine PC is already on the tailnet. Run the receiver stub, then put Funnel
in front of the same port:

```
node receiver/receiver-stub.cjs --port 8086 --host 127.0.0.1
tailscale funnel 8086
```

Funnel prints `https://<machine>.<tailnet>.ts.net/` and answers on port 443 for
that host. Enter `https://<machine>.<tailnet>.ts.net/` as the receiver URL on
the phone (the page adds `/t744/pose`). The first Funnel use asks for one-time
approval in the Tailscale admin console. Stop it with `tailscale funnel off`.

The stub keeps the newest message in memory and prints one line per pose, so it
is also the quickest way to watch the stream from a PC:

```
node receiver/receiver-stub.cjs --port 8086
curl http://127.0.0.1:8086/t744/latest
```

Routes:

| Route | Method | Answer |
| --- | --- | --- |
| `/t744/pose` | `POST` | `200 {"ok":true,"seq":N}`, `400` broken JSON, `413` over 4096 bytes, `422` bad message |
| `/t744/pose` | `OPTIONS` | `204` with CORS headers |
| `/t744/stream` | `GET` | Server-Sent Events: `retry`, the newest message at connect, then one `data: <message>` per accepted message; `: ping` every 15 s |
| `/t744/latest` | `GET` | newest message, `404` before the first one |
| `/health` | `GET` | counters: `received`, `poses`, `rejected`, `streams`, `last_pose_seq`, `latest_seq` |

## Engine side: how the viewer reads the stream

- The viewer is a static page (GitHub Pages) and asks for the receiver URL
  once: `?recv=https://…ts.net` or the field on the page. It is the same base
  URL the phone uses where it says RECEIVER URL.
- It opens `GET <base>/t744/stream` with `EventSource` (Server-Sent Events).
  If SSE fails or is not available it falls back to polling
  `GET <base>/t744/latest` every 100 ms.
- Each message is checked: version 1, type `t744.pose`, numeric `seq`; a
  sequence number already seen is dropped.
- Only a message where `lock.locked` is true, `lock.steady` is true and `pose`
  holds numbers moves the scene camera. A held, acquiring, searching or stale
  message leaves the view frozen and the pose numbers show `–`. The lock pill
  then says `LIVE · HOLD`, `LIVE · NO LOCK` or `LIVE · STALE`.
- No message for more than 1.5 s is stale (`LIVE · STALE`). The scene camera
  uses the same assumed 65 degree field of view over the long side as the
  tracker (`?fov=` changes it).
- The viewer page uses no library and no network call except the receiver.

Start both on the PC in two lines (the first downloads the receiver script
from GitHub Pages, so no repo checkout is needed):

```
curl -fsSL https://connortrue.github.io/t744-workroom-tag-tracker/receiver/receiver-stub.cjs -o receiver-stub.cjs && node receiver-stub.cjs --port 8086 --host 127.0.0.1
tailscale funnel 8086
```

Then open the viewer on the PC, enter the funnel URL (`https://<machine>.<tailnet>.ts.net/`),
and enter the same URL as RECEIVER URL on the phone tracker page.

`createReceiver({quiet:true})` and `validateMessage(msg)` are exported for the
engine to reuse. The stub is tested by `tests/run-step2-tests.cjs` and
`tests/run-step3-tests.cjs`.

## Message format, version 1

```json
{
  "v": 1,
  "type": "t744.pose",
  "seq": 42,
  "t_ms": 1798720000123,
  "lock": { "state": "locked", "locked": true, "steady": true, "hits": 6 },
  "tag": {
    "code": "5",
    "binary": "0101",
    "id": "square_tag:blue-border:4-corner-boxes:centre-dot:white-inside:code:5",
    "side_m": 0.063
  },
  "pose": {
    "method": "single_tag_plane_homography",
    "frame": "tag_centre",
    "position_m": { "x": -0.024, "y": -0.010, "z": -0.148 },
    "distance_m": 0.150,
    "orientation_deg": { "yaw": -4.0, "pitch": 1.6, "roll": -23.3 },
    "rotation": [1, 0, 0, 0, 1, 0, 0, 0, 1],
    "reprojection_rms_px": 0.0
  },
  "confidence": 1.0,
  "camera": {
    "width_px": 480,
    "height_px": 360,
    "focal_px": 376.4,
    "fov_deg": 65,
    "focal_source": "assumed"
  }
}
```

| Field | Unit / meaning |
| --- | --- |
| `v`, `type` | format version and fixed type `t744.pose` |
| `seq` | whole number, counts up per processed frame from page start |
| `t_ms` | phone clock, milliseconds since 1970-01-01 UTC |
| `lock.state` | `acquiring`, `locked`, `held` or `searching` |
| `lock.locked` | true only for `locked` (steady lock); `held`, `acquiring` and `searching` send false |
| `lock.steady` | true only for `locked`: 3 or more steady frames with one code |
| `lock.hits` | steady frames in the current lock |
| `tag.code`, `tag.binary`, `tag.id` | decoded 4-bit code as hex, bits and full tag id; `null` when no tag is seen |
| `tag.side_m` | tag side used for scale, metres (0.063) |
| `pose` | pose object when locked and solved, otherwise `null` |
| `pose.position_m` | camera centre relative to the tag centre, metres, tag frame (see below) |
| `pose.distance_m` | positive distance from the phone to the tag centre, metres |
| `pose.orientation_deg` | yaw, pitch, roll in degrees, tag frame (see below) |
| `pose.rotation` | row-major 3x3, maps camera vectors to tag-frame vectors: `p_tag = rotation * p_cam + position_m` |
| `confidence` | 0..1 quality of the pose; 0 when `pose` is `null` |
| `camera` | frame size in pixels, focal in pixels and the field of view used |

When the lock is not steady the message has the same envelope with
`"pose": null` and `"confidence": 0`. When a lock is `locked` but the pose
failed, the message also carries `pose_reason`. The receiver rejects a message
where `lock.locked` is not true but `pose` is not `null`, and rejects a locked
message without pose numbers.

### Tag frame (pose numbers)

- Origin at the centre of the printed tag.
- `x` right along the tag as the camera sees the printed side, `y` down along
  the tag, `z` into the tag (away from the camera).
- A phone that faces the tag straight on sits at `(0, 0, -d)` with
  `distance_m = d`. Negative `z` means "in front of the tag".
- `orientation_deg`: `rotation = Ry(yaw) * Rx(pitch) * Rz(roll)`. All three are
  0 when the phone faces the tag straight on and its image axes match the tag
  axes. Positive `roll` turns the phone clockwise around the viewing axis, so
  the tag appears to turn counter-clockwise in the image. Positive `yaw` turns
  the camera forward direction toward the tag's `+x` side.
- Camera coordinates: `x` right, `y` down, `z` forward (into the scene).

## What is estimated, and how accurate one square tag can be

Measured by the detector and used directly: the four outer corners of the
square tag, the tag code, and the 63 mm tag side (T-406 square inner card tag).

Estimated, not measured:

1. **Camera focal length.** `getUserMedia` does not report a focal length in
   the browser. The page assumes a 65 degree field of view over the long side
   of the frame (about a 26 mm phone main camera), principal point at the frame
   centre and no lens distortion correction. `?fov=70` changes the assumed
   degrees. `camera.focal_source` is `assumed`.
2. **Pose.** A plane homography from the metric tag plane to the four image
   corners, split with the pinhole matrix into rotation and translation
   (`single_tag_plane_homography`, the same method as T-406
   `two_view_pose.gd`). The translation is scale-true only as far as the 63 mm
   tag side and the focal length are true.
3. **Confidence.** `(1 - orthogonality error / 0.25) * (1 - scale mismatch /
   0.35) * size term`, where the size term is 0 at a 30 px tag side and 1 at
   90 px and above. It says how well the corners fit one square in 3D and how
   large the tag is in the frame. It is not a measured error bar.

Limits with one square tag:

- **Distance error follows the FOV guess.** A 10 percent wrong field of view
  gives roughly a 10 percent wrong distance (about 4 cm at 0.4 m). A phone
  whose main camera is 80 degrees instead of 65 would read about 30 percent
  too close.
- **Corner noise.** One pixel of corner error on a 150 px tag moves distance
  by about 1 percent; on a 60 px tag by about 3 percent and tilt by several
  degrees.
- **Tilt versus distance.** For a nearly face-on, small tag, small changes in
  the perspective can trade tilt for distance (the planar pose ambiguity). The
  corners are rounded to whole pixels, so a true 25 degree yaw on an 84 px tag
  reads as about 28 degrees in the test.
- **Working range.** Below a 30 px tag side no pose is sent. Below about 90 px
  confidence drops. In the code-drawn tests a 63 mm tag at the 65 degree
  assumption reads 0.148 m at 160 px side, 0.297 m at 80 px and 0.113 m at
  210 px.
- **Not measured on a real phone camera.** Real lenses, motion blur, glare and
  the real field of view of the Moto G and the Revvl back cameras have not been
  tested. Treat the first real-phone numbers as approximate.
