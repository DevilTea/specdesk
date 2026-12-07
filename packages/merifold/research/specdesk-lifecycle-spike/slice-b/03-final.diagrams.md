### setup

```mermaid
stateDiagram-v2
  [*] --> configuring
  configuring --> uninitialized: g0CompletedWithoutWorkspace
  configuring --> normal: g0CompletedWithWorkspace
  uninitialized --> normal: initialChangeSetMerged
```

### cred

```mermaid
stateDiagram-v2
  [*] --> valid
  valid --> failed: credentialsFailed
  failed --> valid: credentialsUpdated
```

### arch

```mermaid
stateDiagram-v2
  [*] --> active
  active --> archived: archive
  archived --> active: unarchive
  archived --> deleted: delete
  deleted --> [*]
```

