# ADR 0064: A picture is read by its content when its file has moved

## Status

Accepted on 26 December 2026.

## Context

For each picture file Nexus records the device number, the inode, the change time, the length and the SHA-256 hash. The record cannot be changed later. Reading a picture required all of them to match, and otherwise the request failed with `filesystem_identity_mismatch` and status 500.

Three of these values belong to one mount of one filesystem, not to the picture:

1. **A restore creates new files.** In a restore drill on 26 December 2026 the database and all files came back exactly, but none of the 244 pictures loaded.
2. **A disk can get another device number.** On one running installation, pictures failed because the device number of the same volume had changed.
3. **Nodes can number a shared filesystem differently.** Then only the node that wrote a picture can deliver it.

## Decision

**A file with another identity may be read if its length and its SHA-256 hash match the record.** Nexus reads the whole file for this check before it sends the first byte, so changed content is never delivered. The error for a file that does not match stays the same. The hash is already the name of the file, and publishing already accepts an existing file in the same way.

**The recorded identity stays as it was.** It is not updated after a successful check. Two nodes with different device numbers would otherwise keep replacing each other's value.

**Deleting a file still needs the exact identity.** A wrong delete cannot be undone. If the identity has changed, the file stays and its cleanup remains open.

**This applies to pictures only.** Uploads in progress, import previews and prepared exports live for a short time and still need the exact identity.

## Consequences

- After a restore or a move, pictures load without a repair of the database.
- A picture whose identity has changed is read twice for each request: once for the check and once to send it.
- After a restore, cleanup of unfinished picture files from before the backup can stay open. This costs disk space only.
- On several nodes with different device numbers, an import or export can still fail if its next request reaches another node.
- The tests cover changed identities and changed content. We also restored a real backup and read it from two disks with different device numbers. We have not tested NFS or CephFS.
