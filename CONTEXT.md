# Infinite Quest Nexus

Infinite Quest Nexus separates portable story data from installation recovery so users and operators can choose the correct transfer or recovery workflow.

## Portability and recovery

**System Archive**:
A versioned, cross-instance archive of one current owner's portable authoritative data, original assets, and portable settings. It is a logical migration format, not an exact database or deployment copy.
_Avoid_: System backup, database dump, whole-database export

**Disaster-Recovery Backup**:
An operator-managed recovery set for restoring an installation, including PostgreSQL data, asset storage, and the encryption material and deployment configuration required by that installation.
_Avoid_: System Archive, portable export

**Campaign Archive**:
A portable archive of one campaign, its pinned immutable world version, portable campaign history and state, and the original assets in that campaign's defined scope.
_Avoid_: System Archive, story export

**Readable Story Export**:
A human-readable rendering of a campaign, such as Markdown, HTML, or print-to-PDF, that is not intended for application import or authoritative recovery.
_Avoid_: Campaign Archive, backup

**Current Owner**:
The user whose owned content and preferences define the scope of a System Archive at export time. Source ownership is provenance and does not establish authority on the receiving instance.
_Avoid_: Installation, source user ID

**Portable Setting**:
User, story, prompt, or non-secret provider configuration whose meaning remains valid on another instance. It excludes credentials and host, network, storage, capacity, and deployment configuration.
_Avoid_: Runtime configuration, secret

**Original Asset**:
A retained source image and its portable library metadata, whether or not the image is currently bound to visible story content.
_Avoid_: Illustration, thumbnail, derivative

**Derived Asset**:
A regenerable representation of an Original Asset, such as a thumbnail, that is not authoritative portable data.
_Avoid_: Original Asset

**Operational State**:
Transient execution or access state used to run, resume, observe, or authorize work, rather than to preserve authored or accepted story content.
_Avoid_: Campaign State, portable history

**Archive Fingerprint**:
A stable digest of a portable archive's logical records and Original Assets, independent of creation time and packaging details.
_Avoid_: Archive ID, file checksum

**Import Preview**:
A validated, non-mutating description of an archive and the exact destination operation it would perform.
_Avoid_: Dry run, partial import

**Import Report**:
The durable record of a completed or failed import, including verified counts, normalization, ownership mapping, rebuild work, warnings, and errors.
_Avoid_: Progress message, activity log

**Data Transfer**:
The user-facing area for portable System, Campaign, and World archives; legacy and external imports; and Readable Story Exports.
_Avoid_: Backup console, restore administration

**Compatibility Adapter**:
A validated translation from a supported older or external portable format into the current logical import contract.
_Avoid_: Database migration, silent conversion

**Recovery Set**:
The coordinated database, asset-storage, version inventory, integrity evidence, and separately escrowed encryption material required for disaster recovery.
_Avoid_: System Archive, portable export

**Restore Drill**:
An isolated restoration and verification of a Recovery Set performed before that set is relied upon for production recovery.
_Avoid_: Import Preview, migration test

**Portability Classification**:
The declared treatment of a persisted domain as portable authority, portable after normalization, rebuildable, operational, security authority, or deployment configuration.
_Avoid_: Export flag, table copy rule

**Drill-Proven Recovery Set**:
A Recovery Set that has passed an isolated Restore Drill and application-level continuity checks.
_Avoid_: Created backup, verified archive

**Source Instance**:
The installation whose Current Owner creates a portable archive. It remains independent and unchanged by destination import.
_Avoid_: Primary instance, authoritative instance

**Destination Instance**:
The installation that validates and imports a portable archive under its own ownership and security authority.
_Avoid_: Replica, synchronized instance

## Characters and cast

**Cast**:
The set of characters a campaign tracks, made up of its Starting Character and its Supporting Characters.
_Avoid_: Roster (reserved for a world's character list), NPC list

**Playable Character**:
A character on a world's roster that a new campaign can start as.
_Avoid_: Player character, PC, main character option

**Character Completeness**:
How much of a world character's profile has text, judged on background, personality, motivation, and appearance. A character is complete, needs expansion, or has only a name. It is information and never blocks publishing or a campaign.
_Avoid_: Readiness (reserved for whether a world can start a campaign), thin character

**Starting Character**:
The character a campaign began with, selected from its world's Playable Characters when the campaign starts. It never changes for that campaign.
_Avoid_: Main Character, protagonist, player character, PC

**Point-of-View Candidate**:
A Cast member the player may choose as the Point-of-View Character. The Starting Character always is one; other Cast members are made one by the user or by their world.
_Avoid_: Eligible character, POV-enabled

**Point-of-View Character**:
The Cast member the player controls for a turn, chosen by the player from the Point-of-View Candidates. It is the Starting Character until the player switches.
_Avoid_: Main Character, active character, POV (in prose)

**Supporting Character**:
Any Cast member other than the Starting Character. A Supporting Character remains one while serving as the Point-of-View Character, and the Starting Character never becomes one, even while another character is the Point-of-View Character.
_Avoid_: NPC, side character

**Starting Cast Character**:
A Supporting Character the campaign began with from its world's roster, carrying that world's authored profile as its origin.
_Avoid_: Preset, seeded character, Discovered Character

**Discovered Character**:
A Supporting Character first found in accepted story narration by character tracking.
_Avoid_: Auto character, detected character

**Added Character**:
A Supporting Character the user created directly in the campaign.
_Avoid_: Manual character, custom character

**Observation**:
A fact or claim about a Cast member, recorded from one passage of accepted narration. For the Starting Character, only current location, condition, clothing, goals and status are recorded as Observations.
_Avoid_: Discovered value, detected fact

**Correction**:
A user edit to a Supporting Character's stable field. It stays in force until the user clears it.
_Avoid_: Override, lock, manual correction

**State Edit**:
A user edit to a Cast member's current location, condition, clothing or goals. It stays in force until an Observation from a strictly later turn replaces it.
_Avoid_: Override, current-state correction

**Retraction**:
The user's ruling that one Observation is wrong, so it stops contributing to the character's profile while remaining in history.
_Avoid_: Delete fact, dismissal (reserved for pending review proposals)

**Profile Edit Proposal**:
A lasting change the story reported for a character with an authored profile, held for review. Applying it saves through that character's profile; dismissing it leaves the profile unchanged.

**Character tracking**:
Recording Observations and mentions of Cast members from accepted narration so their profiles stay current. It is fiction-only and applies in both Play Modes.
_Avoid_: Trackers, cast discovery (in user-facing prose)

**Character tracking provider**:
The provider profile a campaign names to track characters. It is never replaced by another one. A campaign without one is on Default, the Auxiliary model with the story model behind it, or on Story provider, always the story model.
_Avoid_: Scan provider, discovery provider

**Automatic match**:
Character tracking attaching a passage to an existing Cast member without review. It can always be undone.
_Avoid_: Auto-match, automatic attachment, auto-merge

**Learned alias**:
An alias added to a Cast member because the user confirmed a match that used it, recording the turn it came from.
_Avoid_: Auto alias, inferred name

**Non-character rule**:
A campaign's record that a phrase, such as "the manager", is not a character, so character tracking never proposes it as a new one.
_Avoid_: Blocklist, ignored name (Ignore is reserved for Cast members)

**Game Tracker**:
A named campaign value with update rules, such as gold or supplies, maintained by the story in Game mode only.
_Avoid_: Tracker (unqualified), character tracking

## Play

**Play Mode**:
Whether a campaign is played as a Game or as a Storyteller story. It is chosen when the campaign is set up and cannot change once the first turn is accepted.
_Avoid_: Turn-control style (implementation term), story mode

**Game**:
The Play Mode in which turns may use stats, assessments, event triggers and Game Trackers.
_Avoid_: RPG mode, legacy mode

**Storyteller**:
The Play Mode in which every turn is fiction-only: no stats, assessments, event triggers or Game Trackers are used.
_Avoid_: Story-only, Story Direction (reserved for the input type)

**Action**:
A turn input describing what the Point-of-View Character attempts, eligible for game resolution in Game mode.
_Avoid_: Move, command

**Story Direction**:
A turn input describing what should happen in the story, without game resolution. The only input in Storyteller mode.
_Avoid_: Scene mode, Storyteller (reserved for the Play Mode)

## Providers

**Provider type**:
The kind of model service a provider profile connects to, chosen when the profile is created. It decides which settings the profile offers and which Wire dialects its requests use.
_Avoid_: Adapter, backend, vendor

**Auxiliary model**:
The text model that does supporting work, such as Flesh out, so that the campaign's story model only has to write the story. It is a provider role of its own with one default for all worlds and campaigns. A campaign can name another profile, or leave the work to its story model. The story model takes over when there is none, or when it cannot do a task.
_Avoid_: Helper model, secondary model, utility model, agent

**Split turn**:
A Storyteller turn in two requests: the story model writes the story and its notes, and then the Auxiliary model writes the choices and the picture prompt.
_Avoid_: Two-step turn, follow-up turn

**Wire dialect**:
The published API standard a request to a provider is written in, such as Chat Completions, Responses, Messages, or LM Studio native. One Provider type may use more than one.
_Avoid_: Protocol, format, API style
