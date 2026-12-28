"""Run the pinned cjio CLI with Python's lossless JSON float serialization."""
import json
import sys

from cjio.cjio import cli

# cjio 0.10.1 overrides json.encoder.float at import time. Its fixed six
# decimals round the default geographic scale (1e-8) to zero on every save.
json.encoder.float = float
cli(args=json.load(sys.stdin) if sys.argv[1:] == ["--args-stdin"] else None)
