# User interface documents

The interface is going to be redesigned from scratch. Earlier design directions, such as "Constructed Atlas Grid", "Quiet Leaf" and "Ember", no longer apply. Do not take colors, shapes, layouts or page structure for new work from them, from past reviews, or from how the current pages look.

The redesign, its order and the decisions made so far are in [issue 559](https://github.com/cmacnichol/infinite-quest-nexus/issues/559). Until a new direction is chosen and written down, there is no design document. Fixes to the current pages follow the page they are on.

The removed design documents are in Git history, last at commit [`669e4bbc`](https://github.com/cmacnichol/infinite-quest-nexus/tree/669e4bbcb01ba49c23c041483e213311b526f1c3/docs/ui).

## What still applies

These documents describe how the interface works, not how it looks. They hold for the current pages and for the new ones.

| Document | Content |
| --- | --- |
| [Client boundary](./CLIENT_CORE_BOUNDARY.md) | Which code belongs in the pages and which in the shared client packages |
| [API contracts and behavior](./API_UI_CONTRACTS.md) | What the server guarantees, and what every page must do about running, failed and irreversible work |
| [Accessibility](./ACCESSIBILITY_SPEC.md) | The WCAG 2.2 AA target and the rules that follow from it |
| [Web Awesome maintenance](./web-awesome-maintenance.md) | How to use, change and upgrade the current controls |
