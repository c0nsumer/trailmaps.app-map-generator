"""Shared fixtures and helpers for the offline test suite."""

import copy
import json
import re

import console
import pytest
from template_inject import inject_config_into_template


@pytest.fixture(autouse=True)
def _default_verbosity():
    """Verbosity is one global, and a test that runs build.main(--quiet)
    leaves it quiet. A later test that reads printed output then passed
    or failed by which tests ran before it: two did on a clone with no
    map cache, where the builds that happened to reset it are skipped."""
    yield
    console.set_verbosity()

EMPTY_TRAILS = {"metadata": {"routes": {}}, "features": []}

# Smallest config inject_config_into_template accepts: every CONFIG_SPEC
# entry with a None default is a required read.
MINIMAL_CONFIG = {
    "name": "My Trails",
    "slug": "my-trails",
    "title": "My Trails Map",
    "bbox": [0, 0, 1, 1],
    "pan_bbox": [0, 0, 1, 1],
}


def inject_config(config, trails=None):
    """Run the injector and return the CONFIG object parsed back out."""
    if trails is None:
        trails = copy.deepcopy(EMPTY_TRAILS)
    out = inject_config_into_template("/*__CONFIG__*/", config, trails)
    return json.loads(re.match(r"const CONFIG = (.*);$", out, re.S).group(1))
