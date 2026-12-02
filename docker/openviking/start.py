"""Resolve deployment placeholders as JSON values before the upstream entrypoint starts."""
import json
import os
from pathlib import Path


# Placeholders whose values OpenViking reads as numbers.
NUMBERS = {"OPENVIKING_EMBEDDING_DIMENSION", "OPENVIKING_CHAT_MAX_TOKENS"}


def resolve(value):
    if isinstance(value, dict):
        return {key: resolve(item) for key, item in value.items()}
    if isinstance(value, str) and value.startswith("${") and value.endswith("}"):
        name = value[2:-1]
        if not os.environ.get(name):
            raise SystemExit(f"Full profile requires {name}")
        return int(os.environ[name]) if name in NUMBERS else os.environ[name]
    return value


config = resolve(json.loads(Path("/etc/openviking/template.json").read_text()))
os.umask(0o077)
path = Path("/tmp/potluck-ov.conf")
path.write_text(json.dumps(config))
os.environ["OPENVIKING_CONFIG_FILE"] = str(path)
os.execvp("openviking-entrypoint", ["openviking-entrypoint"])
