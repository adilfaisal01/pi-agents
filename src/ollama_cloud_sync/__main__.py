"""``python -m ollama_cloud_sync`` entry point."""

import sys

from .cli import entrypoint

if __name__ == "__main__":
    sys.exit(entrypoint())
