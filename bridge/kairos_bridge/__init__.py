"""Put Kairos, an AI discussion participant, into any robot."""

from .body import Body, Cue
from .bridge import DEFAULT_BRAIN_URL, Bridge, clean_for_speech, wake_word_re
from .voice import AgentVoice

__all__ = ["AgentVoice", "Body", "Bridge", "Cue", "DEFAULT_BRAIN_URL", "clean_for_speech", "wake_word_re"]
__version__ = "0.1.0"
