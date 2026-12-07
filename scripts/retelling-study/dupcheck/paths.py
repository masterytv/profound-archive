"""Folders shared by the dup-check scripts (see README.md). Standard library only."""
import os

HERE = os.path.dirname(os.path.abspath(__file__))
# Where the S1 outputs live (default scripts/retelling-study/out).
OUT = os.path.abspath(os.environ.get('RT_OUT_DIR') or os.path.join(HERE, '..', 'out'))
# Where these scripts read and write their working files (default out/dupcheck-work; gitignored).
WORK = os.path.abspath(os.environ.get('DUPCHECK_WORK') or os.path.join(OUT, 'dupcheck-work'))
