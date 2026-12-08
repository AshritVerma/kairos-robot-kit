# Pictures

| File | What it shows | How it was made |
|---|---|---|
| `face-cues.png` | The browser body's face in its four cues | The brain's own page (`brain/public/`) at phone size in headless Chrome. A stand-in for the brain sent it the messages a brain sends, so each cue could be held still. |
| `browser-body.png` | The whole browser body with the hand up | The same page, the same way |
| `remote.png` | The facilitator's phone remote with the hand up | The bridge's own page (`kairos_bridge/web/remote.html`), served by a real bridge with the fake body and a stand-in brain |
| `report.png` | An after-class report | `npm run report` on a run the real brain recorded while a stand-in model server gave canned replies (`brain/test/fake-openai-server.mjs`) |
| `diy-wiring.svg` | How the DIY body is wired | Drawn by hand from the table in [../diy-body.md](../diy-body.md) |

No model wrote anything in these pictures, and nobody's words are in them. The discussion lines come from the kit's invented scenes (`eval/scenes.json`) and its tests, and Kairos's line in `face-cues.png` was written for the picture. The report's models are stand-ins: its counts and its price estimate show the report's layout and say nothing about a real session.

## Making them again

After changing the pages or the report:

```
cd brain && npm ci && npm run build
cd ../bridge && pip install -e ".[test]" playwright
python ../docs/images/make_images.py            # or --only face, --only remote, --only report
```

It needs Chrome, or Playwright's own Chromium (`playwright install chromium`), and no API keys. Fonts differ between computers, so the pictures will differ a little from these.

`diy-wiring.svg` is edited by hand. `bridge/tests/test_docs_images.py` checks that its pins are the ones in `firmware/esp32-kairos/config.h` and in the wiring table, that every picture the docs show is here, and that the PNG files carry nothing but their pixels.
