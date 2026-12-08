"""End to end against a real brain, if one is running with KAIROS_ALLOW_INJECT=1.

    cd brain && npm run build && KAIROS_ALLOW_INJECT=1 PORT=8787 npm start
    KAIROS_LIVE_BRAIN=ws://127.0.0.1:8787/ws/audio pytest bridge/tests/test_live_brain.py

Works with no API keys: the brain then answers with its fallback line.
"""

import asyncio
import os

import pytest

from kairos_bridge import Bridge, Cue
from kairos_bridge.adapters.fake import FakeBody

URL = os.environ.get("KAIROS_LIVE_BRAIN")
pytestmark = pytest.mark.skipif(not URL, reason="set KAIROS_LIVE_BRAIN to a running brain's /ws/audio")


async def test_wake_word_question_reaches_the_body():
    body = FakeBody()
    bridge = Bridge(body, URL, log=lambda _s: None)
    task = asyncio.create_task(bridge.run())
    for _ in range(100):
        if bridge.session_state == "running":
            break
        await asyncio.sleep(0.05)
    assert bridge.session_state == "running"
    # Addressed by the name the brain goes by: Kairos, or its KAIROS_NAME, which it gave when the session started.
    await bridge.inject(f"Hey {bridge.agent_name}, what did the reading say about trust?", "Leo")
    for _ in range(200):
        if body.said:
            break
        await asyncio.sleep(0.05)
    assert body.said, "the brain never answered"
    assert Cue.SPEAKING in body.cues
    bridge.quit()
    await asyncio.wait_for(task, 5)
