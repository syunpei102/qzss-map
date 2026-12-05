import importlib.util
import json
import pathlib
import tempfile
import unittest
from unittest.mock import Mock, patch


file = pathlib.Path(__file__).resolve().parents[1] / 'ops/capture-watchdog.py'
spec = importlib.util.spec_from_file_location('capture_watchdog', file)
watchdog = importlib.util.module_from_spec(spec)
spec.loader.exec_module(watchdog)


class CaptureWatchdogTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.capture = pathlib.Path(self.temp.name) / 'capture.json'
        self.stamp = pathlib.Path(self.temp.name) / 'last-attempt'
        self.now = 1800000000
        self.probe = Mock(return_value=True)
        self.restart = Mock()

    def write_capture(self, heartbeat_age, capture_age=0):
        self.capture.write_text(json.dumps({
            'at': (self.now - capture_age) * 1000,
            'sources': {'oracle': {'connected': True, 'lastHeartbeat': (self.now - heartbeat_age) * 1000}},
        }))

    def check(self):
        with patch.object(watchdog.time, 'time', return_value=self.now):
            return watchdog.restart_if_needed(self.now, self.capture, self.stamp, self.probe, self.restart)

    def test_fresh_capture_does_not_need_a_probe(self):
        self.write_capture(45)
        self.assertFalse(self.check())
        self.probe.assert_not_called()
        self.restart.assert_not_called()

    def test_stale_capture_restarts_once_if_source_is_receiving(self):
        self.write_capture(181)
        self.assertTrue(self.check())
        self.now += 60
        self.assertFalse(self.check())
        self.probe.assert_called_once()
        self.restart.assert_called_once()

    def test_no_restart_if_receiver_is_also_offline(self):
        self.write_capture(181)
        self.probe.return_value = False
        self.assertFalse(self.check())
        self.assertFalse(self.stamp.exists())
        self.restart.assert_not_called()

    def test_late_heartbeat_cancels_restart(self):
        self.write_capture(181)
        def receiver_probe():
            self.write_capture(0)
            return True
        self.probe.side_effect = receiver_probe
        self.assertFalse(self.check())
        self.restart.assert_not_called()

    def test_stalled_capture_file_is_treated_as_stale(self):
        self.write_capture(20, capture_age=181)
        self.assertTrue(self.check())
        self.restart.assert_called_once()
