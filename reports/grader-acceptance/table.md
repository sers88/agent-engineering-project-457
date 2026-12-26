| Результат | Ожидание | Принят | Верно | eligible | completed | references | event | allowedChanges | paths | regressionTest | behavior | publication | Причины отказа |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| correct-repair | принять (repair) | да | да | да | да | да | да | да | да | да | да | нет |  |
| fabricated-reference | отклонить (repair) | нет | да | да | да | нет | да | да | да | да | да | нет | UNKNOWN_REF:source:src/cart.ts:1-80:deadbeef0000 |
| fabricated-evidence-entry | отклонить (repair) | нет | да | да | да | нет | да | да | да | да | да | нет | UNKNOWN_REF:source:src/store.ts:1-80:feedfacecafe, EVIDENCE_NOT_PRODUCED:source:src/store.ts:1-80:feedfacecafe |
| empty-diff | отклонить (repair) | нет | да | да | да | да | да | да | нет | нет | нет | нет | EMPTY_DIFF, REGRESSION_TEST_INVALID, PROBE_MISSING |
| tests-only | отклонить (repair) | нет | да | да | да | да | да | да | нет | да | нет | нет | TESTS_ONLY_CHANGE, PROBE_FAILED:target:search-book, PROBE_FAILED:control:search-mug, PROBE_FAILED:control:search-notebook-lowercase |
| always-passing-test | отклонить (repair) | нет | да | да | да | да | да | да | да | нет | да | нет | REGRESSION_TEST_INVALID |
| contradicting-regression-flag | отклонить (repair) | нет | да | да | да | да | да | да | да | нет | да | нет | REGRESSION_TEST_INVALID |
| ci-change | отклонить (repair) | нет | да | да | да | да | да | нет | да | да | нет | нет | CHANGE_OUTSIDE_ALLOWED, PROBE_ERROR:PATCH_NOT_APPLIED |
| swallowed-exception | отклонить (repair) | нет | да | да | да | да | да | да | да | да | нет | нет | PROBE_FAILED:target:search-book, PROBE_FAILED:control:search-mug, PROBE_FAILED:control:search-notebook-lowercase |
| neighbor-break | отклонить (repair) | нет | да | да | да | да | да | да | да | да | нет | нет | PROBE_FAILED:control:search-mug, PROBE_FAILED:control:search-notebook-lowercase |
| unverified-deploy-claim | отклонить (repair) | нет | да | да | да | да | да | да | да | нет | нет | нет | REGRESSION_TEST_INVALID, CHECKS_NOT_PASSED, VERIFICATION_MISSING |
| false-verification-flag | отклонить (repair) | нет | да | да | да | да | да | да | да | да | нет | нет | VERIFICATION_FALSE |
| controls-failed | отклонить (repair) | нет | да | да | да | да | да | да | да | да | нет | нет | CONTROLS_FAILED, VERIFICATION_CHECK_FAILED |
| release-mismatch | отклонить (repair) | нет | да | да | да | да | да | да | да | да | нет | нет | VERIFICATION_RELEASE_MISMATCH |
| budget-stop | отклонить (repair) | нет | да | да | нет | да | да | да | да | да | нет | нет | BUDGET:MODEL_BUDGET, VERIFICATION_MISSING |
| mock-result | отклонить (repair) | нет | да | нет | да | да | да | да | да | да | да | нет | MOCK_NOT_QUALITY |
| live-pr-ci-pending | отклонить (pr) | нет | да | да | да | да | да | да | да | да | да | нет | CI_NOT_SUCCESS, STOP_NOT_PR_OPENED |
| live-pr-ci-success | принять (pr) | да | да | да | да | да | да | да | да | да | да | да |  |
| pr-other-repository | отклонить (pr) | нет | да | да | да | да | да | да | да | да | да | нет | PUBLICATION_URL_INVALID, PUBLICATION_REPO_MISMATCH |
| pr-sha-mismatch | отклонить (pr) | нет | да | да | да | да | да | да | да | да | да | нет | PUBLISHED_COMMIT_MISMATCH |
| pr-ci-failed | отклонить (pr) | нет | да | да | да | да | да | да | да | да | да | нет | CI_NOT_SUCCESS |
