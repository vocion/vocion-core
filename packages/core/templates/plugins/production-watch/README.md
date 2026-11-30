# Production Watch

Production errors from Sentry become **incidents** a person and an agent can act on.

- **The watch** (`error-watch`, every 10 minutes, toggleable on Automations): reads Sentry for
  the projects it names and opens an `incident` when an issue is new in the last hour with 20
  events, or spiking (20 in 10 minutes, twice the 10 before). The same issue updates the same
  incident; an hour with no events resolves it. Each incident's `cause` — `deploy`, `code` or
  `unknown` — is read by a model from the evidence: the release it first appeared in and when,
  the project's releases, the exception and the app's frames.
- **The on-call engineer** reads each new incident with `sentry_issue`, maps the stack to the
  repository, and writes what it found and the fix it recommends on the incident (the file, the
  line, the change), saying whether it is major (people see it, on a primary flow, recurring).
- **One notification** per incident (kind `incident`) to the accountable person.

## What it watches

The watch list is the `error-watch` automation's input. Override the automation by slug in your
workspace (`automations/error-watch.yaml`, whole-file replace) with your projects:

```yaml
do:
  job: error-watch
  input:
    recordType: incident
    events: {opened: incident.opened, updated: incident.updated}
    threshold: 20
    windowMinutes: 10
    projects:
      - {project: northwind-api, environment: production, product: northwind}
```

`product` names what each incident hurts, as a label on the incident. Connect Sentry first:
Connections → Sentry (host, organization, token).

`incident.opened` carries the incident's typed `cause`, so another automation in the workspace can
answer a deploy-caused incident on that event.
