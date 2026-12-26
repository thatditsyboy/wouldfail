from unittest import mock

import numpy as np
import pytest

from app.calc import add


def test_raises():
    with pytest.raises(TypeError):
        add(1, None)


def test_mock():
    m = mock.Mock()
    m(add(1, 2))
    m.assert_called_once_with(3)


def test_close():
    np.testing.assert_allclose(add(0.1, 0.2), 0.3)
