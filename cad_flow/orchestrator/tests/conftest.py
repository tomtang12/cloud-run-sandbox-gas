import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[2]  # cad_flow/
sys.path.insert(0, str(ROOT))


@pytest.fixture(scope="session", autouse=True)
def prefect_harness():
    from prefect.testing.utilities import prefect_test_harness

    with prefect_test_harness():
        yield
