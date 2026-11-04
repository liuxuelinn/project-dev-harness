#!/usr/bin/env python3
import unittest
from recovery_policy import decide

class RecoveryTests(unittest.TestCase):
    def advice(self, kind, **extra):
        return decide({'kind': kind, 'authorized': True, 'evidence_ref': 'observed:result1', **extra})
    def test_missing_data_prepares(self):
        self.assertEqual('prepare_within_grant', self.advice('precondition')['action'])
    def test_prepared_condition_resumes(self):
        self.assertEqual('continue_original_work', self.advice('precondition', prepared=True)['action'])
    def test_missing_credentials_does_not_retry_three_times(self):
        self.assertEqual('request_missing_input', self.advice('input_gap')['action'])
    def test_temporary_failure_uses_bounded_budget(self):
        self.assertEqual('retry_with_backoff', self.advice('transient', attempts=1, max_attempts=2)['action'])
        self.assertEqual('report_external_gap', self.advice('transient', attempts=2, max_attempts=2)['action'])
    def test_time_budget_stops_retries(self):
        self.assertEqual('report_external_gap', self.advice('transient', elapsed_seconds=30, budget_seconds=30)['action'])
    def test_exhausted_budget_does_not_imply_user_confirmation(self):
        result = self.advice('transient', attempts=2, max_attempts=2)
        self.assertEqual('report_external_gap', result['action'])
        self.assertFalse(result['user_action_required'])
        self.assertFalse(result['harness_block_eligible'])
        self.assertFalse(result['record_recovery_before_block'])
    def test_verified_environment_gap_without_user_action_does_not_block(self):
        result = self.advice('precondition', external_gap_verified=True)
        self.assertEqual('report_external_gap', result['action'])
        self.assertFalse(result['harness_block_eligible'])
    def test_running_operation_waits_without_block_or_new_action(self):
        result = self.advice('external_wait')
        self.assertEqual('wait_external_result', result['action'])
        self.assertFalse(result['harness_block_eligible'])
        self.assertFalse(result['record_recovery_before_block'])
        self.assertFalse(result['external_operation_performed'])
    def test_verified_user_coordination_can_be_block_candidate(self):
        for kind, extra in [('external_wait', {}), ('transient', {'attempts': 2})]:
            result = self.advice(kind, user_action_required=True, **extra)
            self.assertTrue(result['harness_block_eligible'])
            self.assertTrue(result['record_recovery_before_block'])
            self.assertFalse(result['task_state_changed'])
    def test_wait_without_write_grant_does_not_start_or_repeat_operation(self):
        result = self.advice('external_wait', authorized=False)
        self.assertEqual('wait_external_result', result['action'])
        self.assertFalse(result['harness_block_eligible'])
        self.assertFalse(result['external_operation_performed'])
    def test_unknown_write_always_queries_first(self):
        self.assertEqual('query_original_result', self.advice('unknown_result')['action'])
        self.assertEqual('query_original_result', self.advice('unknown_result', authorized=False)['action'])
    def test_no_grant_cannot_prepare(self):
        self.assertEqual('request_scoped_decision', self.advice('precondition', authorized=False)['action'])
    def test_business_ambiguity_requires_decision(self):
        self.assertEqual('request_scoped_decision', self.advice('decision')['action'])
    def test_deterministic_gap_requires_recovery_record_not_fake_retry(self):
        self.assertTrue(self.advice('input_gap')['record_recovery_before_block'])
    def test_no_new_task_state_or_external_action(self):
        for kind in ('precondition', 'input_gap', 'unknown_result', 'transient', 'decision', 'external_wait'):
            result = self.advice(kind)
            self.assertFalse(result['task_state_changed'])
            self.assertFalse(result['external_operation_performed'])
    def test_bad_input_fails_closed(self):
        with self.assertRaises(ValueError): self.advice('transient', max_attempts=0)
        with self.assertRaises(ValueError): decide({'kind': 'input_gap'})
        with self.assertRaises(ValueError): self.advice('external_wait', user_action_required='yes')
        with self.assertRaises(ValueError): self.advice('decision', user_action_required=False)

if __name__ == '__main__':
    unittest.main()
