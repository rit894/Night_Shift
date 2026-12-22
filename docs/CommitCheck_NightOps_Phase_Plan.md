# CommitCheck NightOps | Two-person phase plan

**22-23 December 2026, IST** | [Night_Shift repository](https://github.com/rit894/Night_Shift) | [Hackathon rules](https://www.wemakedevs.org/hackathons/nightshift)

Rithwik owns phases 1-3 from setup through a tested repair. His teammate owns phases 4-7 from independent verification through submission. Each has an estimated 5 hours 30 minutes of hands-on work, including two technically demanding phases. The 6 hours 30 minutes of unattended operation are separate.

| Phase | Owner | Difficulty | Hands-on time | Deliverable |
| --- | --- | --- | --- | --- |
| 1. Commit investigation | Rithwik | High | 90 min | Working Omega Investigator |
| 2. Sample application and tests | Rithwik | Medium | 90 min | Reproducible failure with control cases |
| 3. Repair and progress saving | Rithwik | High | 150 min | Isolated Tirion patch and saved workflow state |
| 4. Independent verification | Teammate | High | 120 min | Omega Auditor, SonarQube checks and morning report |
| 5. Integration and recovery | Teammate | High | 90 min | End-to-end workflow and recorded recovery test |
| 6. Unattended run and evidence | Teammate | Low | 30 min | Verified run log and matching report |
| 7. Demo and submission | Teammate | Medium | 90 min | Public evidence, video and submission confirmation |

## Rithwik | Phases 1-3

### Phase 1 - Commit investigation
**Dec 22, 6:15-7:45 PM**

Use Tirion to set up TypeScript and Omega. Build an Investigator that reads a commit message and diff, extracts an explicit claim and flags ambiguous language for review. Record a short clip of Tirion building the workflow.

**Done when** one command returns the commit ID, claim, changed files and a flag indicating whether the claim is testable. Demonstrate a clear claim and a vague one.

### Phase 2 - Sample application and tests
**Dec 22, 7:45-9:15 PM**

Create a coupon app with a documented 30-minute expiry rule. Make a sample commit that incorrectly accepts a coupon at exactly 30 minutes. Test at 29:59, 30:00 and 30:01 using a fixed clock. Include a correct revision and a vague claim as controls.

**Done when** the faulty revision fails only the boundary test, the correct revision passes all three tests and the vague claim never triggers an edit.

### Phase 3 - Repair and progress saving
**Dec 22, 9:15-11:45 PM**

Use an Omega worker to send confirmed mismatches to Tirion. Allow edits only to the sample implementation on an isolated branch. Protect the tests and leave merging to a reviewer. Save the run ID, completed step, original revision and proposed revision after each relevant action.

**Handoff at 11:45 PM.** Give your teammate the tested revision, sample commit IDs, commands to run and resume, a saved checkpoint, the patch and the Tirion clip. Verify that the original assertion fails before the patch and passes afterwards.

## Teammate | Phases 4-7

### Phase 4 - Independent verification
**Dec 22, 6:15-8:15 PM, in parallel with phases 1-2**

Build an Omega Auditor using sample input records first. Each record should identify the run, original revision, candidate revision, claim and test results. Connect SonarQube Cloud and prepare a Markdown report showing before-and-after evidence, unresolved cases and the next decision for a reviewer. Use Tirion as the primary coding tool.

**Done when** the Auditor distinguishes passing, failing and missing checks. A stale quality result cannot approve another revision. Replace sample inputs with live results during phase 5.

### Phase 5 - Integration and recovery
**Dec 22, 11:45 PM to Dec 23, 1:15 AM**

Connect the Investigator, repair worker and Auditor. Schedule pending reviews and checks for new commits. Record timestamped events and verify the real patch with unchanged tests. Stop the process after saving a patch, restart it with the same run ID and record the recovery.

**Done when** verification resumes without repeating a completed repair. Freeze the tested version, check power and model limits, and finish the recovery demo before starting the qualifying run.

### Phase 6 - Unattended run and evidence
**Dec 23, 1:15-7:45 AM unattended, then 7:45-8:15 AM for review**

Launch the system and leave it untouched. Check the log afterwards for a continuous six-hour window, real work, failures and duplicate actions. Match the report to the run ID and remove secrets from public copies.

**Done when** one qualifying run has a matching log, report and revision. If it fails, reserve 9:00 AM-3:30 PM for a fresh run. Keep the attempts separate. Any troubleshooting is extra time beyond the baseline estimate.

### Phase 7 - Demo and submission
**Dec 23, 4:00-5:30 PM, with a buffer until the 9:30 PM submission target**

Finish the README with setup, execution, recovery and AI-tool disclosures. Check the final main-branch SonarQube gate. Edit a video of at most three minutes showing Tirion, Omega, the failing and passing tests, crash recovery and overnight evidence. Complete the sponsor feedback form and verify the public links while signed out.

**Done when** the submission is confirmed and the receipt saved. The official deadline is December 23 at 11:59 PM IST.
