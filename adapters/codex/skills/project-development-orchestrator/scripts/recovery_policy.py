#!/usr/bin/env python3
"""Pure recovery advice; no retries, external calls, or Harness writes."""
import argparse
import json
import sys


def decide(data):
    kind = data.get('kind')
    if kind not in ('precondition', 'transient', 'input_gap', 'unknown_result', 'decision', 'external_wait'):
        raise ValueError('kind must classify an observed failure')
    if not isinstance(data.get('evidence_ref'), str) or not data['evidence_ref'].strip():
        raise ValueError('evidence_ref required')
    if not isinstance(data.get('authorized'), bool):
        raise ValueError('authorized must be explicit')
    if 'user_action_required' in data and not isinstance(data['user_action_required'], bool):
        raise ValueError('user_action_required must be boolean')
    if kind == 'external_wait':
        action = 'request_external_coordination' if data.get('user_action_required') is True else 'wait_external_result'
    elif kind == 'unknown_result':
        action = 'query_original_result'
    elif not data['authorized'] or kind == 'decision':
        action = 'request_scoped_decision'
    elif kind == 'input_gap':
        action = 'request_missing_input'
    elif kind == 'precondition':
        if data.get('prepared') is True:
            action = 'continue_original_work'
        elif data.get('external_gap_verified') is True:
            action = 'report_external_gap'
        else:
            action = 'prepare_within_grant'
    else:
        attempts = data.get('attempts', 0)
        limit = data.get('max_attempts', 2)
        elapsed = data.get('elapsed_seconds', 0)
        budget = data.get('budget_seconds', 30)
        if any(type(x) is not int or x < 0 for x in (attempts, limit, elapsed, budget)) or limit < 1 or budget < 1:
            raise ValueError('invalid retry budget')
        action = 'retry_with_backoff' if attempts < limit and elapsed < budget else 'report_external_gap'
    requests_user = action in ('request_missing_input', 'request_scoped_decision', 'request_external_coordination')
    if requests_user and data.get('user_action_required') is False:
        raise ValueError('user_action_required conflicts with requested decision or input')
    user_action_required = data.get('user_action_required', requests_user)
    # Eligibility is advice only: callers must still verify a current-stage
    # stop and an actual, completed failed recovery before registering block.
    block_eligible = user_action_required and action in (
        'request_missing_input', 'request_scoped_decision',
        'request_external_coordination', 'report_external_gap')
    return {'action': action, 'evidence_ref': data['evidence_ref'],
            'task_state_changed': False, 'external_operation_performed': False,
            'user_action_required': user_action_required,
            'harness_block_eligible': block_eligible,
            'record_recovery_before_block': block_eligible,
            'note': '分类、授权和证据由执行者核实；建议不构成授权、阻塞登记或自动重试'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--input', default='-')
    args = parser.parse_args()
    try:
        if args.input == '-':
            data = json.load(sys.stdin)
        else:
            with open(args.input, encoding='utf-8') as file:
                data = json.load(file)
        if not isinstance(data, dict):
            raise ValueError('object required')
        print(json.dumps({'ok': True, **decide(data)}, ensure_ascii=False))
    except (OSError, ValueError, TypeError) as error:
        print(json.dumps({'ok': False, 'code': 'RECOVERY_INPUT_INVALID', 'message': type(error).__name__}))
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
