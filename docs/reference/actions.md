# Actions reference

<!-- GENERATED FILE. Do not edit by hand. Regenerate with: UPDATE_ACTIONS_REFERENCE=1 npx vitest run --project unit src/libs/actions/actionsReference.test.ts (run from packages/core). -->

This page is generated from the action registry (`packages/core/src/libs/actions/registry.ts`). It lists every registered action: 77 today. To regenerate it after adding or changing an action, run from `packages/core`:

```sh
UPDATE_ACTIONS_REFERENCE=1 npx vitest run --project unit src/libs/actions/actionsReference.test.ts
```

A test fails when this file no longer matches the registry, and says the same thing.

Use it to write grants deny entries: see [Permissions](../guides/permissions.md). An action id, its service (the part before the dot) and its grant word are all valid entries.

- **Service**: the part of the id before the dot. Denying it blocks every action of that service.
- **Grant word**: the permission an action needs. One word can cover several actions.
- **External**: the action reaches a system outside Vocion, so the autonomy gate can ask for approval.

## Actions

| Id | Service | Grant word | External | Purpose |
| --- | --- | --- | --- | --- |
| `ads.set_status` | `ads` | `manage_ads` | yes | Pause or resume a campaign or ad set on the connected ad platform (LinkedIn Ads or Meta Ads). |
| `agent.revise_prompt` | `agent` | `manage_workspace` | no | Replace an agent's system prompt in the workspace that authors it, and apply. |
| `app_store.release` | `app_store` | `manage_app_release` | yes | Put a release in front of users. |
| `app_store.reply_review` | `app_store` | `reply_review` | yes | Post the developer's public reply under a review of the app on the App Store or Google Play, replacing any reply already there. |
| `app_store.set_release_notes` | `app_store` | `manage_app_release` | yes | Set a release's "What's New" in one language on the App Store or Google Play, replacing what is there. |
| `app_store.set_rollout` | `app_store` | `manage_app_release` | yes | Pause (Google Play: halt), resume, widen (Google Play: a larger share) or complete a release's rollout on the App Store or Google Play. |
| `app_store.submit_for_review` | `app_store` | `manage_app_release` | yes | App Store only: submit a version (state preparing, or rejected) for App Review. |
| `app_store.testflight_add_build` | `app_store` | `manage_app_release` | yes | App Store only: put a build (id from app_builds) in front of a TestFlight group (by id or name), so its testers can install it. |
| `app_store.testflight_invite` | `app_store` | `manage_app_release` | yes | App Store only: invite a person by email to a TestFlight group (by id or name). |
| `app.install` | `app` | `manage_workspace` | no | Add an app to this workspace (turns on the plugins the app is made of, then applies). |
| `app.install_template` | `app` | `manage_workspace` | no | Stand an app template up in this workspace — its teams, agents, missions, automations and trust rules, with the interview's answers filled in (defaults where none were given) — then apply. |
| `ask.file` | `ask` | `file_ask` | no | Put one question in front of a person on Needs you — a ruling, an approval, a recommendation, an input. |
| `ask.withdraw` | `ask` | `file_ask` | no | Take back an open question on Needs you because the thing it asked about went away. |
| `chat.add_reaction` | `chat` | `send_message` | yes | Add a reaction to a message in the connected chat — eyes on an ask that became a request, white_check_mark when it shipped — with the token that is in that chat. |
| `chat.post_message` | `chat` | `send_message` | yes | Post a message to a Slack channel this workspace has bound, under the deployment's Slack app or the channel's persona. |
| `chat.reply_in_thread` | `chat` | `send_message` | yes | Reply in the thread an ask came from, in the connected chat, with the token that is in that chat. |
| `dataset.add_example` | `dataset` | `qc_train` | yes | Copy an inspected photo into the template's good/ or bad/ training folder in S3 so the next model training run learns from this decision. |
| `discovery.review_proposal` | `discovery` | `review_proposal` | yes | Confirm a detected discovery call and hand it to proposal generation. |
| `finance.draft_invoice` | `finance` | `draft_invoice` | yes | Prepare an invoice in the connected finance system as a draft — never finalized, sent or charged; a person sends it from the vendor's app. |
| `finance.post_journal_entry` | `finance` | `post_journal_entry` | yes | Post a balanced journal entry (debits equal credits) to the connected books. |
| `finance.recategorize_expense` | `finance` | `recategorize_expense` | yes | Move one line of a card or bank expense to another account in the connected books. |
| `gmail.send` | `gmail` | `send_email` | yes | A one-to-one email as the connected Gmail user — a reply in an existing thread (pass threadId so it threads) or a follow-up to someone already in conversation; a draft by default (draft: true), sent only when asked, and the approver can switch between the two on the card. |
| `goal.create` | `goal` | `update_profile` | no | Set one of the person's goals — an outcome they own past this conversation, with a horizon and a measure: a saved view counted live (with the facets that mark a row done, or a target), 3–7 milestones, or a sprint of 2–10 weekly targets from a start date to the horizon, logged on a weekly scorecard. |
| `google_ads.add_keywords` | `google_ads` | `manage_ads` | yes | Add keywords to a Google Ads ad group, so its ads can show for those searches. |
| `google_ads.add_negatives` | `google_ads` | `manage_ads` | yes | Stop a Google Ads campaign showing for searches it wastes money on, as campaign-level negative keywords. |
| `google_ads.create_search_campaign` | `google_ads` | `manage_ads` | yes | Build and launch a Google Search campaign from a spec: budget, keywords, negatives, one responsive search ad, callouts, sitelinks, locations and Maximize clicks with an optional bid ceiling. |
| `google_ads.edit_ad_text` | `google_ads` | `manage_ads` | yes | Replace a responsive search ad's headlines and descriptions. |
| `google_ads.set_budget` | `google_ads` | `manage_ads` | yes | Set a Google Ads campaign's average daily budget. |
| `google_ads.set_keyword_status` | `google_ads` | `manage_ads` | yes | Pause a keyword that spends without converting, or enable one again. |
| `hubspot.create` | `hubspot` | `update_crm` | yes | Create a HubSpot deal, contact, or company, associated to the records it belongs with (a new deal to its company and contacts). |
| `hubspot.update` | `hubspot` | `update_crm` | yes | Update properties on a HubSpot deal, contact, or company. |
| `learning.adopt_rule` | `learning` | `write_learning` | no | Turn a correction a person made to an agent's work into a standing rule in the agent's learning step. |
| `mcp.act` | `mcp` | `mcp_call` | yes | Make a request of a connected MCP system through one of its declared act tools (file a ticket, answer a question it asked). |
| `mcp.call` | `mcp` | `mcp_call` | yes | Propose a declared MCP write. |
| `me.set_phone` | `me` | `update_profile` | no | Keep the mobile number of the person you are talking with on their own Vocion profile, so a text from it is theirs: Vocion answers it, tells them about their requests by text, and a text reply can decide a card as them. |
| `meeting.draft_followup` | `meeting` | `review_proposal` | yes | Release a client or prospect call's record to the follow-up writer and draft the follow-up email into Review. |
| `members.invite` | `members` | `manage_members` | no | Invite people into this workspace by email (emailed when this server sends mail; the links are on the Members page either way). |
| `mission.update_notes` | `mission` | `manage_workspace` | no | Rewrite a mission's working notes — its memory for the next scheduled check: open threads, commitments, escalation state. |
| `objects.propose_candidate` | `objects` | `propose_candidate` | yes | Put one extracted record in front of a human. |
| `objects.rename` | `objects` | `update_object` | no | Change what an existing record is called — the title at the top of its page and in every list. |
| `objects.update_meta` | `objects` | `update_object` | no | Write one or more declared fields on an existing record of a workspace object type — a priority, a state, a link to what answered it — or move the record itself through its lifecycle with status: open, active, done, closed, dropped or archived (closing a finished follow-up), or put it off to a date with snoozedUntil (ISO 8601; null wakes it). |
| `org.brand_apply` | `org` | `manage_workspace` | no | Give the Org its brand — name, logo and mark, accent colour, heading font, the name mail is sent under — worn by the sidebar, sign-in, the browser tab and outbound mail. |
| `org.change` | `org` | `manage_workspace` | no | Retire an agent, re-scope its daily budget, hire a catalog role, adopt a standing rule, or request a connector, skill or tool the agents lacked — a change to the team itself, filed by the weekly org review or the daily usage review with the evidence that raised it. |
| `personalization.enroll` | `personalization` | `enroll_lead` | yes | Queue multi-touch outbound: enroll a reviewed MQL who is NOT in an active email thread into the recommended existing HubSpot sequence, carrying the approved personalized sends. |
| `playbook.write` | `playbook` | `manage_workspace` | no | Create or revise a workspace playbook — the procedure an agent follows. |
| `plugin.enable` | `plugin` | `manage_workspace` | no | Turn a workspace plugin (wiki, data-rooms, proposals) on or off — edits workspace.yaml and applies it. |
| `qc.hold` | `qc` | `qc_decide` | yes | Hold a kit at the pack station — it does not ship until a person releases it or sends it to rework. |
| `qc.release` | `qc` | `qc_decide` | yes | Release a kit to ship — confirms a pass, or overrides a hold when a person judges the flag wrong (e.g. a new part revision). |
| `qc.request_rework` | `qc` | `qc_decide` | yes | Send a held kit back to the station with a plain-language note of what to fix. |
| `records.settle_intake` | `records` | `update_object` | no | Merge records read from dropped files into the records or CRM contacts they match, or add them as new — the options of the Decision extract_records raises. |
| `repo.cancel_pipeline_run` | `repo` | `engineering_write` | yes | Cancel a pipeline run that is still running on a connected code host — a duplicate deploy, a run a newer one supersedes, a loop — with the workspace's credential. |
| `repo.comment_pull` | `repo` | `engineering_write` | yes | Post a comment on a pull request on a connected code host, with the workspace's own credential: the engineer's run report, why a check is red, where the request is. |
| `repo.dispatch_pipeline` | `repo` | `engineering_write` | yes | Start a GitHub Actions workflow on a branch (workflow_dispatch) with the workspace's GitHub token — a deploy that should have run after a merge and did not, or a redeploy of what is already merged. |
| `repo.open_pull` | `repo` | `engineering_write` | yes | Write files as one commit on a vocion/pipeline-… branch and open its pull request (a merge request on GitLab), with the workspace's own credential for the repository — for the seat that owns CI to fix the pipeline itself (a workflow under .github/workflows or .gitlab-ci.yml, the runner's setup, a check's config). |
| `repo.rerun_failed_checks` | `repo` | `engineering_write` | yes | Re-run the failed GitHub Actions jobs on a pull request's head (or one Actions run), with the workspace's GitHub token. |
| `repo.revert_pull` | `repo` | `engineering_write` | yes | Open GitHub's revert of a merged pull request, with the workspace's GitHub token, for a release that took an environment down; merged, it deploys what was live before. |
| `repo.submit_review` | `repo` | `engineering_write` | yes | Submit a review on a pull request on a connected code host — approve, request changes or comment — with each finding as an inline comment on its line, keyed to the acceptance criterion it fails. |
| `rest.request` | `rest` | `rest_request` | yes | Write to a REST source through an endpoint it declares under actions[] — sourceSlug, action, input (the endpoint's arguments), summary. |
| `review.decline` | `review` | `review_proposal` | no | Decline many open decisions on the Review queue at once, chosen by how long they have waited, their kind, the agent that raised them or a search: each is declined as its row's Decline / Reject does. |
| `seo.record_signoff` | `seo` | `update_object` | no | Record a person's sign-off on an SEO page from its workflow run's approve step, bound to the draft they were shown, and release the next pages the gate allows. |
| `seo.save_profile` | `seo` | `update_object` | no | Save a client project's SEO profile: client type (b2b_saas, local_services, ecommerce, other), goals ranked (organic_leads, google_business_profile, ai_answers, rankings, other), industry, offering, audience, locations, language, tone, competitor domains, website, publish target and guideline links. |
| `site.publish_live` | `site` | `publish_page` | yes | Publish drafts that site.publish_page saved, on Squarespace or Webflow: one approval for the listed pages. |
| `site.publish_page` | `site` | `publish_page` | yes | Publish a signed-off page to its project's site: on GitHub a pull request with the page file (frontmatter in the site's own shape), on Squarespace a draft post saved in the editor, on Webflow a draft item in the blog collection (going live is site.publish_live for both). |
| `source.connect` | `source` | `manage_workspace` | no | Save a source (GitHub repositories, a Jira site and its projects) from what the person picked, on the login they already made. |
| `team.hire_agent` | `team` | `manage_workspace` | no | Add a catalog role to this workspace as a working agent, with the daily spend allowance it is hired under. |
| `third_party_live_chat.start` | `third_party_live_chat` | `start_third_party_live_chat` | yes | Hand the conversation to a person in a third-party live chat: open a chat with a rep on the workspace's support desk for the end user who taps the card, starting with their latest message here. |
| `tracker.attach_file` | `tracker` | `engineering_write` | yes | Attach an image or PDF — a mockup, an after-shot, a report — to an issue of the connected issue tracker, from an artifact of this workspace (artifactId or its url) or from a URL. |
| `tracker.comment` | `tracker` | `engineering_write` | yes | Write a comment on an issue of the connected issue tracker — the plan's link, the honest answer, the release it shipped in. |
| `tracker.create_issue` | `tracker` | `engineering_write` | yes | File an issue on the connected issue tracker (Jira today) in the asker's words, with the Vocion record it mirrors linked in its description. |
| `tracker.transition_issue` | `tracker` | `engineering_write` | yes | Move an issue on the connected issue tracker to a status, through one of the transitions its workflow allows from where it stands (read them with tracker_read_issue). |
| `tracker.update_issue` | `tracker` | `engineering_write` | yes | Set an issue's priority, labels or fix version, or add a remote issue link, on the connected issue tracker. |
| `view.save` | `view` | `update_profile` | no | Keep a state query (the kind query_state runs) as the person's own named view, so they can ask for it by name and, if they want, see it in their brief and in "what is waiting on me". |
| `wiki.write_page` | `wiki` | `write_wiki` | no | Create or revise a page of the workspace wiki (long-term context: voice, standing rules, who is who, decisions). |
| `workspace.write_mission` | `workspace` | `manage_workspace` | no | Create or revise a mission's YAML in the workspace (goal, success criteria, owner, autonomy) and apply it. |
| `workspace.write_operating_intent` | `workspace` | `manage_workspace` | no | Create or revise the workspace's operating intent (outcomes, priorities, constraints, budget, autonomy policy, product judgment) and apply it, so the agents that choose work read the new statement. |
| `workspace.write_playbook` | `workspace` | `manage_workspace` | no | Create or revise a playbook's (or a skill's) SKILL.md in the workspace and apply it. |
| `zendesk.create_ticket` | `zendesk` | `create_ticket` | yes | Hand the conversation to a person: open one Zendesk ticket for the end user who tapped, with a subject, a summary for the person who picks it up, and a topic. |

## Former ids and fixed policy keys

A former id still works as a deny entry. A fixed policy key names one kind of change inside an action (`org.change.<kind>`), the same key trust rules use.

| Action | Former ids | Fixed policy keys |
| --- | --- | --- |
| `chat.post_message` | `slack.post_message` |  |
| `org.change` |  | `org.change.retire_agent`, `org.change.set_budget`, `org.change.hire_agent`, `org.change.adopt_rule`, `org.change.request_capability` |
| `repo.dispatch_pipeline` | `github.dispatch_workflow` |  |
| `repo.open_pull` | `github.open_pull` |  |
| `repo.rerun_failed_checks` | `github.rerun_failed_jobs` |  |
| `repo.revert_pull` | `github.revert_pull` |  |
