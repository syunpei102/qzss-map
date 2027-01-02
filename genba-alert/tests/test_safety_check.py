import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

from safety_check import NO_BUTTON, NO_REPLY, SAFE, SLOT_S, Heard, SafetyCheck


def heard(terminal=1, at=10, receiver="坑口", rssi=-80, alert=7, **kw):
    return Heard(alert, terminal, at, receiver, rssi, **kw)


class SafetyCheckTest(unittest.TestCase):
    def setUp(self):
        self.check = SafetyCheck(7, [1, 2, 3], started_at=0)

    def test_three_states_are_told_apart(self):
        self.check.add(heard(1))
        self.check.add(heard(2, safe=True))
        self.assertEqual([self.check.status(n) for n in (1, 2, 3)], [NO_BUTTON, SAFE, NO_REPLY])
        self.assertEqual(self.check.unconfirmed(), [1, 3])

    def test_late_automatic_reply_does_not_undo_safe(self):
        self.check.add(heard(safe=True, at=20))
        self.check.add(heard(at=30))
        self.assertEqual(self.check.status(1), SAFE)

    def test_times_tell_who_was_late(self):
        check = SafetyCheck(7, [1, 2], started_at=100)
        check.add(heard(at=145.5))
        check.add(heard(at=142))                             # あとから着いた，先の返事
        check.add(heard(at=190, safe=True))
        check.add(heard(at=220, safe=True))
        self.assertEqual((check.times(1), check.times(2)), ((42, 90), (None, None)))

    def test_time_of_gathering_is_the_second_press(self):
        check = SafetyCheck(7, [1], started_at=0, two=True)
        check.add(heard(at=5, safe=True))
        self.assertEqual(check.times(1), (5, None))
        check.add(heard(at=60, safe=True, there=True))
        self.assertEqual(check.times(1), (5, 60))

    def test_other_alerts_and_unknown_terminals_are_ignored(self):
        self.assertFalse(self.check.add(heard(alert=6, safe=True)))
        self.assertFalse(self.check.add(heard(99)))
        self.assertEqual(self.check.status(1), NO_REPLY)

    def test_clear_place_names_one_receiver(self):
        self.check.add(heard(receiver="坑口", rssi=-100))
        self.check.add(heard(receiver="沢側", rssi=-80))
        self.assertEqual(self.check.place(1).receivers, ("沢側",))

    def test_unclear_place_names_two_receivers(self):
        for name, rssi in (("坑口", -84), ("沢側", -80), ("事務所", -110)):
            self.check.add(heard(receiver=name, rssi=rssi))
        self.assertEqual(self.check.place(1).receivers, ("沢側", "坑口"))
        self.assertFalse(self.check.place(1).clear)

    def test_newest_reply_replaces_old_place_in_any_order(self):
        self.check.add(heard(receiver="沢側", rssi=-90, at=70))
        self.check.add(heard(receiver="坑口", rssi=-50, at=10))
        self.assertEqual(self.check.place(1).receivers, ("沢側",))
        self.assertEqual(self.check.place(1).at, 70)

    def test_forwarded_reply_counts_as_received_but_gives_no_place(self):
        self.check.add(heard(via=2))
        self.assertEqual(self.check.status(1), NO_BUTTON)
        self.assertIsNone(self.check.place(1))

    def test_calls_only_unconfirmed_people_and_slows_down(self):
        self.check.add(heard(2, safe=True))
        self.assertEqual(self.check.due_call(59), [])
        self.assertEqual(self.check.due_call(60), [1, 3])
        self.assertEqual(self.check.due_call(61), [])
        self.assertEqual(self.check.due_call(1800), [1, 3])
        self.assertEqual(self.check.due_call(1900), [])
        self.assertEqual(self.check.due_call(2100), [1, 3])

    def test_reply_slots_do_not_overlap(self):
        self.assertAlmostEqual(self.check.reply_delay(3), 2 * SLOT_S)
        self.assertAlmostEqual(self.check.reply_delay(3, asked=[1, 3]), SLOT_S)

    def test_report_shows_age_motion_and_missing_clue(self):
        self.check.add(heard(1, at=10, moving=False))
        self.check.add(heard(2, safe=True))
        first, second = self.check.report(now=250, names={1: "A班1"})
        self.assertEqual(first, "A班1: 応答待ち／坑口の近く(推定，4分0秒前，古い)／動きなし")
        self.assertEqual(second, "端末3: 連絡なし／場所の手がかりなし")


if __name__ == "__main__":
    unittest.main()
