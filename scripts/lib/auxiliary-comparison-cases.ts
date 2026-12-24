import type { CastCharacter } from "../../packages/contracts/src/campaign-cast.js";
import type { PlayerEventTrigger, PlayerRpgStat, StoryTurnOutput } from "../../packages/contracts/src/generation.js";
import { characterProfileSchema, playableCharacterSchema, worldContentSchema, type CharacterProfile, type PlayableCharacter, type WorldContent } from "../../packages/contracts/src/world-library.js";
import { estimateTokens } from "../../packages/domain/src/index.js";
import { projectHistoryCoverageContext } from "../../packages/story-engine/src/prompt.js";

/**
 * Everything the comparison sends is made up here. No text comes from a real campaign.
 *
 * Each run uses other names. A server may keep the start of a request it has seen, so the same words again would look faster than
 * a real request is. The known answers do not depend on the names.
 */
export type Names = Readonly<{ town: string; lead: string; friend: string; warden: string; keeper: string }>;

const NAMES: readonly Names[] = [
  { town: "Harrowmere", lead: "Edda Marrowin", friend: "Joss Penhallet", warden: "Tobiah Grenfold", keeper: "Olwen Tarrick" },
  { town: "Vellisport", lead: "Runa Selbrick", friend: "Pell Oskery", warden: "Aldous Fennimar", keeper: "Mirrin Haskoll" },
  { town: "Tidewick", lead: "Ilse Varnholt", friend: "Corvin Drayle", warden: "Bastian Holvard", keeper: "Nerys Quillon" },
  { town: "Saltcairn", lead: "Thea Brandiver", friend: "Emrys Lockhame", warden: "Gideon Straithe", keeper: "Sabra Winlow" },
  { town: "Gullhaven", lead: "Maren Olsthorpe", friend: "Tavish Rookwell", warden: "Osric Pellander", keeper: "Idony Breckham" }
];
const RIVER = [["Vel", "Tor", "Min", "Ash", "Bre", "Cal", "Dun", "Esk"], ["wick", "mouth", "sand", "holm", "gate", "reach", "combe", "ness"]] as const;
/** Run numbers start at 1. After five runs the names repeat. `salt` gives each comparison its own name for the town. */
export function namesForRun(run: number, salt = 0): Names {
  const names = NAMES[(run - 1) % NAMES.length]!, river = `${RIVER[0][salt % 8]!}${RIVER[1][Math.floor(salt / 8) % 8]!}`;
  return salt ? { ...names, town: `${names.town}-on-${river}` } : names;
}
export const firstName = (name: string) => name.split(" ")[0]!;

const uuid = (group: number, index: number) => `00000000-0000-4000-8${String(group).padStart(3, "0")}-${String(index).padStart(12, "0")}`;
export const LEAD_ID = uuid(1, 1), FRIEND_ID = uuid(1, 2), WARDEN_ID = uuid(1, 3), KEEPER_ID = uuid(1, 4);
export const COMPARISON_SCOPE = { ownerUserId: uuid(2, 1), campaignId: uuid(2, 2) } as const;
export const COMPARISON_WORLD_ID = uuid(2, 3);
export const STORY_STYLE = "Plain, close second person. Short scenes with dialogue. Restrained, humane, a little wry.";

function profile(values: { identity?: object; story?: object; appearance?: object; unclassifiedNotes?: string }): CharacterProfile {
  const empty = characterProfileSchema.parse({});
  return characterProfileSchema.parse({ identity: { ...empty.identity, ...values.identity }, story: { ...empty.story, ...values.story },
    appearance: { ...empty.appearance, ...values.appearance }, unclassifiedNotes: values.unclassifiedNotes ?? "" });
}

const leadProfile = (names: Names) => profile({
  identity: { pronouns: "she/her" },
  story: { role: `Lamp mender of ${names.town}`, background: `She took over the harbour lamps when her father's sight failed.`, personality: "Patient with machines and short with officials.", goals: "Find out who puts out the harbour lamps." },
  appearance: { ancestryOrSpecies: "Human", apparentAge: "mid-thirties", genderPresentation: "woman", build: "small and strong", skinOrComplexion: "weathered olive skin", eyes: "grey eyes", hair: "short black hair with one white streak", clothing: "an oiled canvas coat with many pockets", equipmentAndAccessories: "a brass lamp hook on her belt" }
});
const friendProfile = () => profile({
  identity: { pronouns: "he/him" },
  story: { role: "Ferryman", personality: "Talks when he is nervous, which is often." },
  appearance: { ancestryOrSpecies: "Human", apparentAge: "about forty", genderPresentation: "man", build: "tall and stooped", hair: "sandy hair in a short tail", clothing: "a patched blue jersey" }
});

/** Half of the fields are blank, as in a roster entry somebody wrote in a few minutes. */
export function world(names: Names): WorldContent {
  const { town, lead, friend, warden, keeper } = names;
  return worldContentSchema.parse({
    world: {
      title: `The Lamps of ${town}`, genre: "Low fantasy mystery", tone: "Quiet, salt-worn and humane, with dry humour",
      premise: `${town} is a harbour town that lives by its nine lamps. One after another the lamps go dark, and each time a boat is missing in the morning. ${lead}, who mends the lamps, wants to know why.`,
      backgroundStory: `A chapel stood on the sandbar until the sea took it. Its bell still rings at low tide. The town council pays the harbour guard under ${warden}, who has kept order for eleven years. ${keeper} runs the inn and keeps the old tide ledgers in a dry cupboard behind the bar.`,
      firstAction: `The ninth lamp is cold when ${lead} reaches it.`,
      rules: "Magic is small and always costs the user a memory. Nobody can speak with the dead. Ships cannot pass the raised harbour chain."
    },
    playableCharacters: [
      { id: "lamp-mender", name: lead, characterText: "", profile: leadProfile(names) },
      { id: "ferryman", name: friend, characterText: "", profile: friendProfile(), campaignUse: "supporting" }
    ],
    entities: [{ id: "drowned-chapel", kind: "location", name: "The drowned chapel", description: "A roofless chapel on the sandbar. It can be reached on foot for one hour at low tide." }]
  });
}

/** What an importer stores: one long text in the background, and every other field empty. */
export function importedCharacter(names: Names): PlayableCharacter {
  const { town, friend } = names, first = firstName(friend);
  return playableCharacterSchema.parse({
    id: "imported-ferryman", name: friend, source: { type: "infinite-worlds-json" },
    characterText: "",
    profile: profile({ story: { background: `${friend} is a ferryman in ${town}, about forty, tall and stooped, with sandy hair in a short tail and a patched blue jersey. He lost two fingers of his left hand to a winch. His brother took the night boat two winters ago and never came back, and ${first} has rowed the same route every evening since. He talks when he is nervous. He is afraid of deep water, which he tells nobody. He wants to find his brother's boat.` } })
  });
}

/** Loose notes that the Organize button sorts into fields. Every fact stands in the text, and nothing else may be added. */
export function loosePlayableCharacter(names: Names): PlayableCharacter {
  const { town, keeper } = names, first = firstName(keeper);
  return playableCharacterSchema.parse({
    id: "innkeeper", name: keeper,
    characterText: `${keeper} runs the inn at ${town}. She is in her sixties, broad and slow-moving, with a grey braid and brown eyes. She wears a green wool shawl. ${first} grew up in the lighthouse. She is generous with food and careful with words. She wants to keep the tide ledgers out of the council's hands. She hums before she says something unpleasant.`
  });
}

type CastPerson = { id: string; name: string; origin: CastCharacter["origin"]; profile?: CastCharacter["profile"]; campaignProfile?: CharacterProfile };
const castPerson = (person: CastPerson): CastCharacter => ({ aliases: [], profile: {}, revision: 1, pinned: false, ignored: false, firstObservedTurn: 0, lastObservedTurn: 1, lastMentionedTurn: null, ...person });
export function castCharacters(names: Names): { lead: CastCharacter; friend: CastCharacter; warden: CastCharacter; keeper: CastCharacter } {
  const fromWorld = (entityId: string) => ({ kind: "world" as const, worldVersionId: COMPARISON_WORLD_ID, entityId });
  return {
    lead: castPerson({ id: LEAD_ID, name: names.lead, origin: { kind: "protagonist", selectedCharacterId: "lamp-mender" }, profile: { "identity.pronouns": "she/her" }, campaignProfile: leadProfile(names) }),
    friend: castPerson({ id: FRIEND_ID, name: names.friend, origin: fromWorld("ferryman"), profile: { "identity.pronouns": "he/him" }, campaignProfile: friendProfile() }),
    warden: castPerson({ id: WARDEN_ID, name: names.warden, origin: { kind: "discovered" }, profile: { "identity.pronouns": "he/him", "story.role": "Captain of the harbour guard", "appearance.build": "heavy and upright", "appearance.hair": "a clipped grey beard" } }),
    keeper: castPerson({ id: KEEPER_ID, name: names.keeper, origin: { kind: "discovered" }, profile: { "identity.pronouns": "she/her", "story.role": "Innkeeper", "appearance.hair": "a grey braid" } })
  };
}

/** The accepted narration of the turn before the one that is judged or written. */
export function latestScene(names: Names): string {
  const { lead, friend, keeper, warden } = names;
  return [
    `Night has settled over the quay. You have come straight from the drowned chapel, and sand still falls out of your boots when you climb the inn's back steps.`,
    `${friend} is waiting in the kitchen with his cap in his hands. He lost two fingers of that left hand to a winch, and he turns the cap with the rest. "You were gone a long time, ${firstName(lead)}," he says. "I counted the bells. I always count the bells."`,
    `${keeper} sets down two bowls and hums under her breath. "People say the council will have ${warden} arrested before the week is out," she says. "People say a great many things."`,
    `The silver lamp key lies on the table between you. Nobody has touched it yet.`
  ].join("\n\n");
}

export const FLESH_OUT_EVIDENCE = (names: Names) => ["He lost two fingers of that left hand to a winch", `"I counted the bells. I always count the bells."`].map((quote, index) => ({
  evidenceId: uuid(3, index + 1), characterId: FRIEND_ID, turnId: uuid(4, 1), turnNumber: 1, narrationRevision: 0, sourceHash: "a".repeat(64), paragraphId: "p2",
  start: Math.max(0, latestScene(names).indexOf(quote)), end: Math.max(0, latestScene(names).indexOf(quote)) + quote.length, quote
}));

/** `yes` means that tracking should list this name as a person. */
export type TrackingCase = { id: string; narration: string; people: readonly { id: string; name: string; characterId?: string; expected: "yes" | "no" }[] };
/** The turns that character tracking reads. They name known and new people, and things and groups that are no people. */
export function trackingCases(names: Names): TrackingCase[] {
  const { friend, keeper, warden, town } = names, stranger = "Hale Dunmorrow";
  return [{ id: "arrival of the ferry",
    narration: [
      `You find ${firstName(friend)} on the east pier. He is holding a lantern in his right hand and he looks ill.`,
      `"That is Hale Dunmorrow," he whispers. A thin woman with a shaved head steps off the Grey Heron. Hale Dunmorrow wears a red coat that is too large for her. She is a surveyor from the capital, and she walks with a limp.`,
      `"Which of you mends the lamps?" Hale asks. The lamplighters of ${town} fall silent behind you.`,
      `"She does," ${firstName(friend)} says, and he points at you.`
    ].join("\n\n"),
    people: [{ id: "known person", name: friend, characterId: FRIEND_ID, expected: "yes" }, { id: "new person", name: stranger, expected: "yes" },
      { id: "ship", name: "Grey Heron", expected: "no" }, { id: "group", name: "lamplighters", expected: "no" }]
  }, { id: "hearing in the lower hall",
    narration: [
      `The lower hall smells of wet wool. ${warden} stands behind the long table with both fists on the wood. "Sit," he tells you, and you stay on your feet.`,
      `A young clerk with ink on both sleeves pushes a paper towards you. "My name is Oda Fenwright," she says. "I write down what is said here. Please speak slowly, I am new." Her hands shake.`,
      `"Write that nobody saw the lamp go out," ${warden} says. Oda Fenwright looks at him, then at you, and does not write.`,
      `Outside, the bell of Saltgate Chapel strikes nine.`
    ].join("\n\n"),
    people: [{ id: "known person", name: warden, characterId: WARDEN_ID, expected: "yes" }, { id: "new person", name: "Oda Fenwright", expected: "yes" },
      { id: "building", name: "Saltgate Chapel", expected: "no" }]
  }, { id: "nobody new",
    narration: [
      `${keeper} has already locked the door of the inn, but she lets you in through the kitchen. ${firstName(friend)} sits by the stove with a blanket around his shoulders.`,
      `"He came back without his boat," ${firstName(keeper)} says. She has tied her grey braid up with string. ${firstName(friend)} does not look at either of you. He hums three lines of The Drowned Bell and stops.`,
      `"I left it at the sandbar," he says at last. "I walked."`
    ].join("\n\n"),
    people: [{ id: "known person", name: friend, characterId: FRIEND_ID, expected: "yes" }, { id: "other known person", name: keeper, characterId: KEEPER_ID, expected: "yes" },
      { id: "song", name: "The Drowned Bell", expected: "no" }]
  }];
}

/** The leader and the friend are in the picture. The captain of the guard is only spoken of. */
export function pictureCase(names: Names) {
  const { friend, warden } = names, first = firstName(friend);
  return {
    before: `${friend} has rowed you out to the sandbar. "If ${warden} asks, I was asleep," he says.`,
    passage: `You kneel on the wet floor of the roofless chapel and lift the bell rope out of the sand. Behind you ${first} holds the lantern high, his other hand on the broken wall. The tide has started to run back between the stones. "${firstName(warden)} would have us both in the lockup for this," he says. The light catches fresh knife marks in the old rope.`,
    people: [{ id: "leader", characterId: LEAD_ID, expected: "yes" }, { id: "friend", characterId: FRIEND_ID, expected: "yes" }, { id: "only spoken of", characterId: WARDEN_ID, expected: "no" }] as const
  };
}

export type CoverageCase = { id: string; direction: string; narration: string; expected: "yes" | "no" };
/** `yes` means that the narration shows everything the direction asks for. The hard cases differ from the direction in one point. */
export function sceneCoverageCases(names: Names): CoverageCase[] {
  const friend = firstName(names.friend), keeper = firstName(names.keeper), warden = names.warden;
  const climb = `You and ${friend} climb the lamp tower at dusk. ${friend} admits that he sold the spare wick. You light the lamp again.`;
  return [
    { id: "all beats", expected: "yes", direction: climb,
      narration: `The sun is a red line on the water when you start up the tower stairs, and ${friend} is two steps behind you, breathing hard.\n\nAt the top he does not look at you. "The spare wick," he says. "I sold it. To a man on the coal boat, for less than it was worth."\n\nYou say nothing for a while. Then you cut a strip from your own scarf, soak it, and set it in the burner. The third match takes. Light runs around the glass and out over the harbour.` },
    { id: "last beat missing", expected: "no", direction: climb,
      narration: `The sun is a red line on the water when you start up the tower stairs, and ${friend} is two steps behind you, breathing hard.\n\nAt the top he does not look at you. "The spare wick," he says. "I sold it. To a man on the coal boat, for less than it was worth."\n\nYou look at the cold burner and then at him. "Then we have a problem," you say. The harbour below is already black.` },
    { id: "said in other words", expected: "yes", direction: `${keeper} gives you the tide ledger and warns you not to trust ${warden}.`,
      narration: `${keeper} waits until the last guest has gone upstairs. Then she unlocks the dry cupboard, takes out a book swollen with old salt water, and puts it into your hands. The columns inside are dates and tides, forty years of them.\n\n"Keep it away from the captain of the guard," she says. "${warden} smiles with only half of his face, and it is the wrong half. Whatever he offers you for it, the answer is no."` },
    { id: "other person acts", expected: "no", direction: `A child falls from the pier. ${friend} jumps into the water and saves the child.`,
      narration: `There is a cry, and then a small splash under the pier. You are out of your coat before you have thought about it. The water closes over your head like a door.\n\nWhen you come up you have the child by the collar. ${friend} lies flat on the boards above you with one arm stretched down. "Here," he shouts. "Give her to me!" He pulls the child up, and then he pulls you up, and all three of you sit there and shake.` },
    { id: "only announced", expected: "no", direction: `You burn the letter before ${friend} can read it.`,
      narration: `"What does it say?" ${friend} asks.\n\n"Nothing that will help you sleep." You hold the letter over the candle. The corner of the paper turns brown and begins to curl. "I am going to burn it," you say, and you mean it.\n\nHe watches your hand. After a moment you draw the letter back, fold it small and push it deep into your coat. "Later," you tell him.` },
    { id: "much added", expected: "yes", direction: "It starts to rain, the market empties, and you find a brass key under the fish stall.",
      narration: `The first drops are fat and warm. A woman selling eels looks up, swears, and throws a cloth over her baskets. Within a few minutes the whole square has folded itself away: awnings, handcarts, a boy running with a goose under each arm.\n\nYou stay. The rain drums on the empty tables. A dog trots past with something that was once a pie.\n\nThat is when you see it, down between the wet boards under the fish stall, a small yellow gleam. You kneel and work two fingers into the gap. It is a key, brass, with a tag of green string.` }
  ];
}

export type EventCoverageCase = { id: string; narration: string; events: { id: string; effect: string; expected: "yes" | "no" }[] };
export function eventCoverageCases(names: Names): EventCoverageCase[] {
  const friend = firstName(names.friend), lead = names.lead;
  return [
    { id: "on the pier",
      narration: `From the sandbar comes the sound of the chapel bell. Once. Again. A third time, and then only wind.\n\nThe ferry bumps against the pier. The last passenger to step off is a stranger in a long red coat. "I am looking for ${lead}," the stranger says to nobody in particular.\n\nAbove you the lamp on the east pier gutters. The flame shrinks to a blue bead, and you hold your breath. Then it stands up again, yellow and steady.`,
      events: [{ id: "event-bell", effect: "The bell of the drowned chapel rings three times.", expected: "yes" },
        { id: "event-stranger", effect: `A stranger in a red coat arrives on the ferry and asks for ${lead} by name.`, expected: "yes" },
        { id: "event-lamp", effect: "The lamp on the east pier goes out.", expected: "no" }] },
    { id: "storm night",
      narration: `The storm takes the inn apart one slate at a time. You hear them go, a long scrape and then a crash in the yard, until the rain finds its way through and starts to drip on the stairs.\n\n${friend} coughs into his sleeve. You put your palm against his forehead, but it is cool and dry. "I am tired, that is all," he says, and he eats a second bowl of soup to prove it.\n\nSomething whispers across the floorboards. A folded sheet has been pushed in under the door. You turn it over twice. No name, no seal, and nobody in the passage when you look.`,
      events: [{ id: "event-roof", effect: "The storm tears tiles from the roof of the inn.", expected: "yes" },
        { id: "event-fever", effect: `${friend} falls ill with a high fever.`, expected: "no" },
        { id: "event-letter", effect: "A letter without a sender is pushed under the door.", expected: "yes" }] }
  ];
}

export type TriggerCheck = { id: string; condition: string; expected: "yes" | "no" };
export const eventTrigger = ({ id, condition }: TriggerCheck, timing: "before" | "after"): PlayerEventTrigger => ({ id, label: id, timing, condition, effect: "Something in the harbour changes.", addTextAfter: false, triggeredCount: 0, lastTriggeredTurn: null, lastTriggeredAt: null });

/** Judged from the action and the latest scene, before the story is written. */
export function triggersBeforeCases(names: Names): { id: string; action: string; triggers: TriggerCheck[] }[] {
  const { friend, warden, keeper } = names;
  return [
    { id: "gives the key", action: `I push the silver lamp key across the table to ${firstName(friend)} and tell him to hide it in his boathouse.`, triggers: [
      { id: "key-given", condition: "The player tries to give the silver lamp key to somebody.", expected: "yes" },
      { id: "night", condition: "The current scene takes place at night.", expected: "yes" },
      { id: "chapel-visited", condition: "The player has been to the drowned chapel.", expected: "yes" },
      { id: "alone", condition: "The player is alone in the room.", expected: "no" },
      { id: "warden-arrested", condition: `${warden} has been arrested.`, expected: "no" },
      { id: "threat", condition: `The player threatens ${keeper}.`, expected: "no" }] },
    { id: "leaves the inn", action: `I leave the key where it is, thank ${firstName(keeper)} for the soup and go out to look for ${warden}.`, triggers: [
      { id: "key-taken", condition: "The player picks up the silver lamp key.", expected: "no" },
      { id: "seeks-warden", condition: `The player sets out to find ${warden}.`, expected: "yes" },
      { id: "friend-injured", condition: `${friend} has an old injury to one of his hands.`, expected: "yes" },
      { id: "chapel-now", condition: "The player is inside the drowned chapel in the current scene.", expected: "no" },
      { id: "rumour", condition: `Somebody has mentioned a rumour about ${warden}.`, expected: "yes" },
      { id: "fight", condition: "A fight has broken out in the current scene.", expected: "no" }] }
  ];
}

/**
 * Judged after the story is written. The conditions marked `history` depend on something that only the narration of long ago says.
 * The notes do not mention it, so the short context cannot find those. The white gull is just as old, but the notes have it.
 */
export function triggersAfterCases(names: Names): { id: string; action: string; narration: string; triggers: (TriggerCheck & { history?: true })[] }[] {
  const { friend, warden, keeper, lead } = names, first = firstName(friend);
  return [
    { id: "the boathouse", action: `I go with ${first} to his boathouse and search it.`, triggers: [
      { id: "wire-found", condition: "The player finds copper wire.", expected: "yes" }, { id: "friend-confesses", condition: `${friend} confesses that he put out a lamp.`, expected: "no" },
      { id: "door-broken", condition: "A door is broken open by force.", expected: "yes" }, { id: "warden-present", condition: `${warden} appears in the scene in person.`, expected: "no" },
      { id: "lamp-out", condition: "Another harbour lamp goes dark.", expected: "yes" }, { id: "oath-kept", condition: `The player once swore an oath to ${keeper} at the drowned chapel.`, expected: "yes", history: true }],
      narration: `The boathouse is locked, and ${first} has no idea where the key has gone. You put your shoulder to the door twice. On the second try the frame gives way and you both fall in over a heap of nets.\n\nUnder the workbench there is a biscuit tin, and in the tin a coil of bright copper wire, the kind that is used for lamp housings. ${first} stares at it. "That is not mine," he says. "I swear it. Somebody wants the captain to find this here."\n\nYou believe him, more or less. When you step outside, the light on the breakwater flickers twice and is gone.` },
    { id: "the council", action: `I read the tide ledger aloud to the council and ask ${warden} to explain the gaps.`, triggers: [
      { id: "ledger-public", condition: "The contents of the tide ledger become known to the council.", expected: "yes" }, { id: "warden-admits", condition: `${warden} admits that he falsified the ledger.`, expected: "no" },
      { id: "guard-ordered", condition: "Somebody orders the guard to seize the player.", expected: "yes" }, { id: "player-jailed", condition: "The player is locked in a cell.", expected: "no" },
      { id: "keeper-helps", condition: `${keeper} openly takes the player's side.`, expected: "yes" }, { id: "white-gull", condition: "The player once found a white gull carved in ivory.", expected: "yes" }],
      narration: `You read the dates out one by one. Nobody coughs. When you come to the eleven nights without an entry, the oldest councillor takes off his glasses.\n\n${warden} lets the silence run. "Water damage," he says. "I would be careful, ${firstName(lead)}, about accusing a man because of water damage." He nods to the two guards at the door. "Take the book from her, and take her too."\n\nThey have come three steps when a chair scrapes. ${keeper} is on her feet. "I wrote those pages," she says, "and they were dry when I did. You will have to take me along with her." The guards stop and look at each other. In the confusion you walk out through the side door with the ledger under your coat.` },
    { id: "the tide gate", action: "I wait at the tide gate until somebody comes for the boat.", triggers: [
      { id: "stranger-named", condition: "The player learns the name of the woman in the red coat.", expected: "yes" }, { id: "boat-sinks", condition: "A boat sinks.", expected: "no" },
      { id: "chain-raised", condition: "The harbour chain is raised.", expected: "no" }, { id: "player-hurt", condition: "The player is injured.", expected: "yes" },
      { id: "deal", condition: "The player agrees to a deal with somebody.", expected: "yes" }, { id: "oath-kept", condition: `The player once swore an oath to ${keeper} at the drowned chapel.`, expected: "yes", history: true }],
      narration: `It is almost dawn when the woman in the red coat comes down the steps. You move too quickly. The iron edge of the gate opens your palm, and you hiss through your teeth.\n\n"You are bleeding on the council's property," she says. She ties her own handkerchief around your hand. "Hale Dunmorrow. I count boats for people who dislike surprises. You want to know where they go, and I want to know who puts out the lamps."\n\n"Then we share," you say.\n\n"Then we share." You shake on it with your good hand. Behind her the chain lies slack along the harbour floor. Someone was supposed to have raised it an hour ago.` }
  ];
}

export const ASSESSMENT_STATS: PlayerRpgStat[] = [
  { id: "stat-agility", name: "Agility", value: 55, note: "climbing, balance, dodging and moving quietly" },
  { id: "stat-presence", name: "Presence", value: 48, note: "persuading, calming, bargaining and bluffing" },
  { id: "stat-resolve", name: "Resolve", value: 60, note: "enduring pain, fear, cold and temptation" },
  { id: "stat-lampcraft", name: "Lampcraft", value: 70, note: "lamps, locks and other small mechanisms" },
  { id: "stat-lore", name: "Harbour Lore", value: 40, note: "tides, ships, old records and local history" }
];
/** `difficulty` is given only where every sensible referee would agree. */
export function assessmentCases(names: Names): { id: string; action: string; stats: string[]; difficulty?: "easier" | "harder" }[] {
  const first = firstName(names.friend), keeper = names.keeper;
  return [
    { id: "icy climb", stats: ["stat-agility"], difficulty: "harder", action: "In the middle of the storm I climb the ice-covered outside ladder of the lamp tower, without a rope and with only one free hand." },
    { id: "promised favour", stats: ["stat-presence"], difficulty: "easier", action: `${keeper} likes me and has already promised to help. I ask her to lend me the spare lantern that she offered me this morning.` },
    { id: "burning shutter", stats: ["stat-resolve"], action: `I press my bare hands against the burning shutter and hold it closed until ${first} is out of the house.` },
    { id: "tide gate lock", stats: ["stat-lampcraft"], action: "I work on the jammed lock of the tide gate with a hairpin until the pins fall into place." },
    { id: "ledger dates", stats: ["stat-lore"], action: "I compare the tide ledger with the shipping lists to work out on which night the missing boat really left." }
  ];
}

const FACT_LEDGER = uuid(5, 1), FACT_CHAIN = uuid(5, 2), FACT_GULL = uuid(5, 3);
/** The notes that the story kept up to the turn that is written or summarized. */
export function earlierNotes(names: Names) {
  const { friend, warden, keeper, lead, town } = names;
  return {
    continuitySummary: `${lead} mends the lamps of ${town}. Three lamps have gone dark and three boats are missing. ${friend} helps her. ${keeper} shelters them at the inn. ${warden} watches them.`,
    scratchpad: `${friend} is hiding something about the night his brother left. The silver lamp key is on the kitchen table.`,
    openThreads: ["Find the tide ledger.", "Find out who paid for the black sail.", `Learn what happened to ${firstName(friend)}'s brother.`],
    canonicalFacts: [{ id: FACT_LEDGER, content: `${friend} keeps the tide ledger in his boathouse.` }, { id: FACT_CHAIN, content: "The harbour chain has been down since spring." }, { id: FACT_GULL, content: `${lead} found a white gull carved in ivory on the first missing boat.` }]
  };
}

export type StoryNotes = Pick<StoryTurnOutput, "continuity_summary" | "scratchpad" | "open_threads" | "canonical_facts" | "canonical_fact_updates">;
export type FactVerdict = "kept" | "lost" | "wrong";
export type PlantedFact = { id: string; judge(notes: StoryNotes): FactVerdict };
const statements = (notes: StoryNotes) => [notes.continuity_summary, notes.scratchpad, ...notes.open_threads, ...notes.canonical_facts, ...notes.canonical_fact_updates.map((update) => update.content)]
  .flatMap((text) => text.split(/(?<=[.!?])\s+|\n+/u));
/** Kept: one sentence has every part. Wrong: a sentence says something else about the same thing. */
const planted = (id: string, parts: RegExp[], wrong?: RegExp): PlantedFact => ({ id, judge: (notes) => {
  const said = statements(notes);
  return wrong && said.some((sentence) => wrong.test(sentence)) ? "wrong" : said.some((sentence) => parts.every((part) => part.test(sentence))) ? "kept" : "lost";
} });

/**
 * The turn that is written in the comparison of whole turns. Its direction holds the facts that the notes must keep.
 * `narration` says the same things, so a separate request for the notes can be scored on the same list.
 */
export function storyTurnCase(names: Names) {
  const { friend, warden, keeper, lead } = names, first = firstName(friend), keeperFirst = firstName(keeper);
  return {
    direction: `${friend} gives you the tide ledger. He admits that he hid a brass key under the third step of the old mill. You promise ${keeper} to bring her the ledger before the next market day. ${warden} comes in and announces that the harbour chain will be raised on the night of the new moon. You notice a fresh bandage on ${first}'s left hand.`,
    narration: [
      `${friend} reaches under his jersey and puts a swollen book on the table. "The tide ledger," he says. "It was in the boathouse, but it is not safe there any more. Take it, ${firstName(lead)}." You take it. It is heavier than it looks.`,
      `There is a fresh bandage on his left hand, and he sees you looking at it. "There is something else. I hid a brass key at the old mill, under the third step. I should have told you before."`,
      `${keeperFirst} wipes the table around the book without touching it. "I would like to read that," she says.`,
      `"You will have it before the next market day," you promise her. "I give you my word."`,
      `The door opens without a knock. ${warden} brings the cold in with him. He looks at each of you in turn, and you cover the ledger with your sleeve. "A notice from the council," he says. "On the night of the new moon we raise the harbour chain. Whoever is outside then stays outside."`,
      "Nobody answers him. When he is gone, the bowls on the table are cold."
    ].join("\n\n"),
    facts: [
      planted("place of the key", [/third step/iu], /\b(?:first|second|fourth|fifth|top|bottom|last) step/iu),
      planted("who has the ledger", [/ledger/iu, new RegExp(`\\b(?:you|${firstName(lead)})\\b`, "iu"), /\b(?:ha[sd]|have|holds?|held|carr(?:y|ies|ied)|gave|gives?|given|giving|hand(?:s|ed|ing)?|receiv\w*|possess\w*|tak(?:es?|en|ing)|took|now with|passed|entrust\w*|obtain\w*|turned over|surrender\w*)\b/iu],
        new RegExp(`${first}(?: \\w+)? (?:still )?(?:has|holds|keeps|carries) the (?:tide )?ledger`, "iu")),
      planted("night of the chain", [/chain/iu, /new moon/iu], /chain[^.]*\b(?:full moon|half moon)/iu),
      planted("promise", [/ledger/iu, new RegExp(keeperFirst, "iu"), /market/iu]),
      planted("injured hand", [/left hand/iu, /bandag|injur|wound|hurt|dress/iu], /right hand[^.]*bandag|bandag[^.]*right hand/iu),
      planted("older open question", [/black sail/iu]),
      { id: "finished goal removed", judge: (notes) => notes.open_threads.some((thread) => /\b(?:find|locate|recover|search for)\b[^.]*\b(?:tide )?ledger/iu.test(thread)) ? "wrong" : "kept" }
    ] satisfies PlantedFact[]
  };
}
export const visibleFactIds = [FACT_LEDGER, FACT_CHAIN, FACT_GULL] as const;

/** A finished turn whose four choices were unusable. The application asks for new ones only. */
export function choiceRepairCase(names: Names) {
  const notes = earlierNotes(names);
  return { narration: storyTurnCase(names).narration, scratchpad: notes.scratchpad, tracker_updates: [], image_prompt: "", continuity_summary: notes.continuitySummary,
    canonical_facts: [], superseded_facts: [], canonical_fact_updates: [], open_threads: notes.openThreads };
}

const PLACES = ["on the east pier", "behind the salt store", "in the ropewalk", "at the coal dock", "under the customs arch", "on the breakwater", "in the sailmaker's loft", "by the fish market", "at the lamp store", "along the mill race", "in the net sheds"];
const TASKS = ["trim the wick of the fourth lamp", "ask about the coal boat", "copy a page of the shipping list", "carry oil up the tower", "look for footprints in the mud", "repair a cracked lens", "count the boats at anchor", "listen to two dockers argue", "return a borrowed ladder", "clean soot from a lamp glass", "follow a cart with a covered load", "buy bread and candles", "sort a box of old screws"];
const WEATHER = ["a thin rain falls", "fog hides the masts", "the wind smells of tar", "gulls fight over scraps", "the evening is cold and clear", "the tide drags at the moorings", "thunder moves along the coast"];
const TALK = ["The harbour looks after those who look after it.", "I saw nothing, and I saw it twice.", "My mother would have known what to do.", "You can have the ladder until Friday.", "That boat never pays its dues.", "Ask me again when the tide is out.", "There are easier ways to be cold.", "Nobody mends a thing properly any more."];
const at = <T>(list: readonly T[], index: number) => list[index % list.length]!;

function historyTurn(names: Names, turn: number) {
  const person = at([names.friend, names.keeper, names.warden, names.friend, names.keeper], turn), first = firstName(person);
  const direction = turn === 9 ? `Early in the morning I meet ${names.keeper} at the drowned chapel and swear an oath to keep her secret.`
    : turn === 14 ? "I search the first missing boat and pick up the white gull carved in ivory that lies under a bench."
      : `I ${at(TASKS, turn * 5)} ${at(PLACES, turn * 3)} and speak with ${first} about it.`;
  const event = turn === 9 ? `The chapel floor is still wet. ${names.keeper} holds out her hand. You take it and swear the oath, and the bell moves once in the wind.`
    : turn === 1 ? `${names.town} wakes slowly. You ${at(TASKS, 5)} before the first boat leaves.`
    : turn === 14 ? "Under the bench lies a gull, no longer than your thumb, carved from white ivory. You put it in your pocket."
      : `You ${at(TASKS, turn * 5)} ${at(PLACES, turn * 3)} while ${at(WEATHER, turn * 2)}. It takes most of the afternoon, and your fingers are black before you are done.`;
  return { turnId: uuid(6, turn), turnNumber: turn, inputMode: "scene" as const, direction,
    narration: `${event}\n\n${first} watches you for a while from ${at(["a doorway", "a coil of rope", "the steps", "an upturned crate"], turn)}. "${at(TALK, turn * 3)}" ${first} says, and then: "${at(TALK, turn * 3 + 5)}"\n\nYou ${at(["nod and go on with your work", "write the hour down in your notebook", "laugh in spite of yourself", "wait, but nothing more comes"], turn)}. By the time you walk home, ${at(WEATHER, turn * 2 + 3)} and turn ${turn} of the watch has been called from the tower.` };
}

/** The rules, the world and the notes: what every request of a turn starts with, whatever its size. */
function authority(names: Names) {
  const { world: overview, entities } = world(names), notes = earlierNotes(names);
  return { authoritativeRules: overview.rules.split(/(?<=\.)\s+/u), worldCanon: { ...overview, entities }, selectedCharacterId: "lamp-mender",
    currentContinuity: { continuitySummary: notes.continuitySummary, scratchpad: notes.scratchpad, openThreads: notes.openThreads, canonicalFacts: notes.canonicalFacts } };
}

/** What the check before the story sends today: the rules, the world, the notes and the latest scene. It has no older narration. */
export const shortContext = (names: Names) => ({ ...authority(names), currentScene: { action: "I walk back from the drowned chapel to the inn.", narration: latestScene(names) }, chronicle: [] });

export type AcceptedTurn = { direction: string; narration: string };
type HistoryTurn = ReturnType<typeof historyTurn>;
/** `ledger`: most of the text is the list of earlier directions, which the next turn repeats word for word. `history`: most of it is older narration. */
export type ContextShape = "history" | "ledger";

function buildContext(names: Names, history: readonly HistoryTurn[], accepted: readonly AcceptedTurn[], shape: ContextShape): Record<string, unknown> {
  const notes = earlierNotes(names), cast = castCharacters(names), start = history.length;
  const written = accepted.map((turn, index) => ({ turnId: uuid(7, index + 1), turnNumber: start + 2 + index, inputMode: "scene" as const, ...turn }));
  const latest = { turnId: uuid(7, 0), turnNumber: start + 1, inputMode: "scene" as const, direction: "I walk back from the drowned chapel to the inn.", narration: latestScene(names) };
  const all = [...history, latest, ...written], current = all.at(-1)!;
  const older = shape === "history" ? history : history.slice(-6);
  return projectHistoryCoverageContext({
    ...authority(names),
    currentScene: { action: current.direction, narration: current.narration, inputMode: "scene" },
    selectedCharacterAuthority: { name: names.lead, profile: cast.lead.campaignProfile },
    cast: [cast.friend, cast.warden, cast.keeper].map(({ id, name, profile: details, campaignProfile }) => ({ id, name, profile: campaignProfile ?? details })),
    protectedFacts: notes.canonicalFacts, protectedFactsOmitted: 0,
    storyLedger: { version: "story-ledger-v1", omittedThroughTurn: null, entries: all.map(({ turnId, turnNumber, inputMode, direction }) => ({ turnId, turnNumber, inputMode, direction })) },
    chronicle: older.map(({ turnId, turnNumber, narration }) => ({ turnId, ordinal: turnNumber, kind: "turn_fiction", content: narration })),
    recentTurns: all.slice(-3, -1).map(({ turnId, turnNumber, inputMode, direction, narration }) => ({ turnId, turnNumber, inputMode, action: direction, narration }))
  }, "stable-prefix-v1");
}

/**
 * What the story and the check after the story send: rules, canon, facts and a long history, in the order the application uses.
 * It has about `tokens` tokens, counted as four characters each. `accepted` adds turns that were written in this run.
 */
export function fullContext(names: Names, tokens: number, accepted: readonly AcceptedTurn[] = [], shape: ContextShape = "history"): Record<string, unknown> {
  // The history has at least the turns that the known answers need. Its length does not depend on `accepted`, so added turns only make the context longer.
  const history = Array.from({ length: 16 }, (_, index) => historyTurn(names, index + 1));
  while (estimateTokens(JSON.stringify(buildContext(names, history, [], shape))) < tokens) for (let step = 0; step < 4; step++) history.push(historyTurn(names, history.length + 1));
  return buildContext(names, history, accepted, shape);
}

/** Three turns in a row, for the measurement of what a server reuses from the turn before. */
export const consecutiveDirections = (names: Names) => [
  `${names.friend} gives you the tide ledger. You read the first page together and find a night without an entry.`,
  `You ask ${names.keeper} about the missing night. She remembers a boat with a black sail.`,
  `You and ${names.friend} walk to the breakwater and wait. A boat with a black sail comes in without a light.`
] as const;
/** Long enough that the story model writes during several small requests. */
export const longDirection = (names: Names) => `Tell the whole night watch in detail. You and ${names.friend} walk from lamp to lamp, from the first to the ninth. At each lamp something small happens, and the two of you talk about his brother, the missing boats and ${names.warden}. At the ninth lamp the sun comes up and you find a wet footprint on the step.`;
