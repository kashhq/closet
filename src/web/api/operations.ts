/**
 * The API's parity manifest (#191; docs/plans/2026-11-12-json-api.md
 * section 5): every /api/v1 operation, and how every page write route and
 * every MCP write tool relates to one. A feature is done when its domain
 * function has a page caller, an API caller, and an MCP caller where an
 * agent needs it (AGENTS.md). test/integration/api-parity.spec.ts holds the
 * app to this file.
 */

/**
 * Every /api/v1 route's operationId. apiPlugin refuses a route whose id is
 * not here (requireContract), so a twin below can name only a real one, and
 * a typo fails tsc.
 */
export const OPERATIONS = [
  'getOpenApi',
  'signIn',
  'signOut',
  'getMe',
  // #192a: the wardrobe's reads (no page write twins them; their matrix
  // routes are GET /wardrobe and GET /wardrobe/:id).
  'listGarments',
  'getGarment',
  // #192b: the garment writes, each its page route's twin (PAGE_WRITES).
  'createGarment',
  'updateGarment',
  'deleteGarment',
  'setGarmentStatus',
  'setGarmentCondition',
  'cloneGarment',
  'addGarmentCopies',
  // #1439: merging a duplicate into another garment.
  'mergeGarment',
  'tagGarment',
  'bulkUpdateGarments',
  // #192c: the photo, the repair log and the link import.
  'replaceGarmentPhoto',
  'rotateGarmentPhoto',
  'saveGarmentCutout',
  'retryGarmentCutout',
  'redoGarmentCutout',
  'logGarmentRepair',
  'deleteGarmentRepair',
  'importGarmentFromLink',
  // #959: a garment's public link (#669).
  'shareGarment',
  'stopSharingGarment',
  // #193a: wears, washes and away, then outfits.
  'wearGarment',
  'unwearGarment',
  'washGarment',
  'washGarments',
  'setGarmentAway',
  'listOutfits',
  'getOutfit',
  'createOutfit',
  'updateOutfit',
  'deleteOutfit',
  'reactToOutfit',
  // #1395: Love and choose its pieces, the session page's.
  'loveOutfitAndChoosePieces',
  // #959: an outfit's public link (#669).
  'shareOutfit',
  'stopSharingOutfit',
  // #193b: the calendar, Today's Wear this, the week plan and its template.
  'listCalendarEntries',
  'createCalendarEntry',
  'replaceCalendarEntryOutfit',
  'moveCalendarEntry',
  'setCalendarEntryWorn',
  'deleteCalendarEntry',
  'wearOutfit',
  'planWeek',
  'undoWeekPlan',
  'getWeekTemplate',
  'saveWeekTemplate',
  // #194a: trips and packing.
  'listTrips',
  'getTrip',
  'createTrip',
  'updateTrip',
  'deleteTrip',
  'addTripOutfit',
  'moveTripOutfit',
  'removeTripOutfit',
  'wearTripOutfit',
  'setTripGarmentPacked',
  'addTripItem',
  'setTripItemPacked',
  'removeTripItem',
  'copyTripItems',
  // #194b: the wishlist (the agent's inbox, its decisions, "Bought it") and
  // capsules. A new wishlist item, and "Bought a different one", are
  // createGarment's (`destination`, `boughtForNeedId`).
  'getWishlist',
  'markWishlistSeen',
  'getWishlistNeed',
  'decideWishlistPick',
  'decideWishlistNeed',
  'buyWishlistItem',
  // #1359: the agent's styling sessions, read and decided.
  'listStylingSessions',
  'getStylingSession',
  'decideStylingSession',
  'returnGarment',
  'getGoesWith',
  'listCapsules',
  'getCapsule',
  'createCapsule',
  'updateCapsule',
  'deleteCapsule',
  'changeCapsuleMembers',
  'changeGarmentCapsules',
  // #193c: ideas (the Ideas tab and Styling's Shuffle), the pick, clashes,
  // the temperature feedback and outfit selfies.
  'listIdeas',
  'pickOutfit',
  'avoidGarmentPair',
  'allowGarmentPair',
  'sendTemperatureFeedback',
  'setCalendarEntrySelfie',
  'deleteSelfie',
  'getSelfiePhoto',
  // #193d: saved looks (Inspiration), their pieces, the match view's read
  // and its two writes, and the photo's bytes to the owner's device.
  'listLooks',
  'createLook',
  'importLookFromLink',
  'getLook',
  'updateLook',
  'deleteLook',
  'replaceLookPhoto',
  'addLookPiece',
  'setLookPieces',
  'updateLookPiece',
  'deleteLookPiece',
  'getLookRecreation',
  'saveLookAsOutfit',
  'findLookPiece',
  'getLookPhoto',
  // #195a: Today's read, and the weather: the forecast where you are and a
  // trip's, the settings, the place search and a trip's destination.
  'getToday',
  'getWeather',
  'searchPlaces',
  'setWeatherHome',
  'clearWeatherHome',
  'setWeatherHere',
  'clearWeatherHere',
  'setTemperatureUnit',
  'resetTemperatureOffset',
  'getTripWeather',
  'setTripDestination',
  // #588: insights and the year in review (reads), sizes, measurements and
  // the brand hint.
  'getInsights',
  'getRecap',
  'getSizes',
  'saveMeasurements',
  'setLengthUnit',
  'listBrandSizes',
  'addBrandSize',
  'updateBrandSize',
  'deleteBrandSize',
  // #195c: the style profile and its outfit rules, and the wardrobes shared
  // with you (sharing admin stays web-only: SHARING_ADMIN).
  'getStyleProfile',
  'saveStyleProfile',
  'addOutfitRule',
  'deleteOutfitRule',
  'listSharedWardrobes',
  // #1285 (#681 B1): "Ask your agent", the asker's side, the twins of
  // #1286's pages (PAGE_WRITES); the agent's claim and answer are
  // MCP_WRITES' agentOnly (#1287).
  'listAgentRequests',
  'createAgentRequest',
  'getAgentRequest',
  'withdrawAgentRequest',
  'markAgentRequestSeen',
  // #1384 PR A: housekeeping proposals, the owner's side, the twins of the
  // pages (PAGE_WRITES); proposing is MCP_WRITES' agentOnly.
  'listHousekeepingProposals',
  'getHousekeepingProposal',
  'confirmHousekeepingProposal',
  'dismissHousekeepingProposal',
  // #1384 PR C1: the owner's review of a merge proposal's pair.
  'mergeHousekeepingPair',
  // #1384 PR C2: the owner's confirm of a bought proposal's purchase.
  'buyHousekeepingProposal',
  // #196b: the changes feed (a native client's sync; no page twin).
  'listChanges',
] as const;
export type OperationId = (typeof OPERATIONS)[number];

export function isOperationId(id: string): id is OperationId {
  return (OPERATIONS as readonly string[]).includes(id);
}

/**
 * The endpoint issues that will give a pending route its twin (plan section
 * 6). An issue leaves this list when its last pending route does.
 */
type EndpointIssue =
  /** Insights, sizes. */
  '#195';

/**
 * A write's API twin: one operation, or each of the few a write that takes
 * two shapes splits into (POST /calendar plans an outfit, or with `replace`
 * changes an entry's; schedule_outfit likewise), any of which its matrix
 * route's `api` may reach.
 */
export type Twin = OperationId | readonly [OperationId, ...OperationId[]];

/** A twin's operations, one or several. */
export function twinOperations(twin: Twin): readonly OperationId[] {
  return typeof twin === 'string' ? [twin] : twin;
}

/**
 * How a write relates to the API, exactly one of:
 *  - `api`: the twin's operationId (or ids, Twin); its matrix cases replay
 *    on the twin (the matrix route's `api`) and must answer the same outcome;
 *  - `webOnly`: why a native client never gets it (plan section 6, owner
 *    decision 9: step-up credentials, sharing admin, exports, the browser's
 *    own plumbing);
 *  - `pending`: the endpoint issue that adds its twin.
 */
export type Parity =
  | { readonly api: Twin }
  | { readonly webOnly: string }
  | { readonly pending: EndpointIssue };

/**
 * MCP's view: a tool's API twin, the endpoint issue that adds it, or why
 * only an agent calls it (the agent's provenance-carrying suggestions). Listed,
 * not required: MCP and API parity is not retrofitted (#191).
 */
export type ToolParity =
  | { readonly api: Twin }
  | { readonly agentOnly: string }
  | { readonly pending: EndpointIssue };

// The web-only reasons (plan section 6, owner decision 9), each said once.
const STEP_UP = {
  webOnly:
    'step-up: changes or hands out a credential behind the current password, which a token never stands in for',
} as const;
const AGENT_ACCESS = {
  webOnly:
    'agent access and the Devices list: managing the credentials themselves',
} as const;
const SHARING_ADMIN = {
  webOnly:
    'sharing admin: invites, accepting, declining, removing a share and making it view only',
} as const;
const ORDER_MAIL = {
  webOnly: 'the order-email import: a review list of the household inbox',
} as const;
const MULTI_ADD = { webOnly: 'the multi-add drafts (plan section 6)' } as const;
// Select mode's Archive, Restore and Mark washed (#677) act on the grid's selection,
// or on "Select all" resolved from its filters, which only the page holds:
// a client keeps its own selection and calls the writes that take ids.
const GRID_SELECTION = {
  webOnly:
    "select mode's verbs over the grid's selection or filters: a client archives and restores through PUT /garments/{id}/status and washes through POST /garments/washes",
} as const;
const WEB_PUSH = {
  webOnly:
    "Web Push: the browser's subscription and its reminders (a native client's push is APNs, #197)",
} as const;
const BROWSER_TELEMETRY = {
  webOnly: "the browser's own telemetry: web vitals and client errors",
} as const;
const FORM_FRAGMENT = {
  webOnly: "redraws part of a page's form and writes nothing",
} as const;
const FORM_STAGING = {
  webOnly:
    "stages a photo for the add form a person reviews before saving: the API saves at once (POST /garments, POST /garments/link-imports) and a garment's photo is PUT /garments/{id}/photo (plan section 7)",
} as const;

type WriteMethod = 'POST' | 'PUT' | 'PATCH' | 'DELETE';

/**
 * Every page route that is not a GET, keyed `METHOD /template` as Fastify
 * registered it (every optional feature on), a POST that only renders
 * included. A new one fails the parity spec until it is classified here; a
 * removed one fails until its line goes.
 */
export const PAGE_WRITES: Readonly<
  Record<`${WriteMethod} /${string}`, Parity>
> = {
  // Account and credentials.
  'POST /auth/login': { api: 'signIn' },
  'POST /auth/logout': { api: 'signOut' },
  'POST /auth/register': {
    webOnly:
      'account creation: a native client signs in to an account made here',
  },
  'POST /auth/validate/register': FORM_FRAGMENT,
  'POST /auth/validate/update-email': FORM_FRAGMENT,
  'POST /auth/change-password': STEP_UP,
  'POST /auth/update-email': STEP_UP,
  'POST /auth/update-name': {
    webOnly:
      "account management: the account's own display name, edited on its web page like the rest of the account",
  },
  'POST /auth/delete-account': STEP_UP,
  'POST /auth/sign-out-everywhere': STEP_UP,
  'POST /auth/tokens': STEP_UP,
  // The OAuth consent (#1290): hands a client a code for a grant, behind
  // the account's email and password; OAuth itself is plumbing, not a
  // domain operation (plan 4.9).
  'POST /oauth/authorize': STEP_UP,
  // SSO (#1483): linking the account's identity hands out a way in, behind
  // the password and a fresh sign-in at the provider; break-glass is the
  // host's one-time recovery sign-in, which no client performs.
  'POST /auth/sso/link': STEP_UP,
  'POST /auth/break-glass': {
    webOnly:
      'a one-time sign-in from a code the operator printed on the host (make break-glass): recovery, not a client operation',
  },
  'POST /auth/tokens/:id/revoke': AGENT_ACCESS,
  'POST /auth/devices/:id/revoke': AGENT_ACCESS,

  // The wardrobe.
  'POST /wardrobe': { api: 'createGarment' },
  'POST /wardrobe/properties-fragment': FORM_FRAGMENT,
  'POST /wardrobe/:id': { api: 'updateGarment' },
  'DELETE /wardrobe/:id': { api: 'deleteGarment' },
  'POST /wardrobe/:id/archive': { api: 'setGarmentStatus' },
  'POST /wardrobe/:id/restore': { api: 'setGarmentStatus' },
  'POST /wardrobe/:id/share': { api: 'shareGarment' },
  'POST /wardrobe/:id/share/stop': { api: 'stopSharingGarment' },
  'POST /wardrobe/:id/clone': { api: 'cloneGarment' },
  'POST /wardrobe/:id/copies': { api: 'addGarmentCopies' },
  'POST /wardrobe/:id/merge': { api: 'mergeGarment' },
  'POST /wardrobe/:id/condition': { api: 'setGarmentCondition' },
  'POST /wardrobe/:id/repairs': { api: 'logGarmentRepair' },
  'POST /wardrobe/:id/repairs/:repairId/delete': {
    api: 'deleteGarmentRepair',
  },
  'POST /wardrobe/:id/tag': { api: 'tagGarment' },
  'POST /wardrobe/bulk': { api: 'bulkUpdateGarments' },
  'POST /wardrobe/bulk/archive': GRID_SELECTION,
  'POST /wardrobe/bulk/restore': GRID_SELECTION,
  'POST /wardrobe/bulk/washed': GRID_SELECTION,
  'POST /wardrobe/bulk/capsule': { api: 'changeCapsuleMembers' },
  'POST /wardrobe/:id/photo': { api: 'replaceGarmentPhoto' },
  'POST /wardrobe/:id/photo/rotate': { api: 'rotateGarmentPhoto' },
  'POST /wardrobe/:id/nobg': { api: 'saveGarmentCutout' },
  'POST /wardrobe/:id/cutout/retry': { api: 'retryGarmentCutout' },
  'POST /wardrobe/:id/cutout/redo': { api: 'redoGarmentCutout' },
  'POST /wardrobe/new/photo': FORM_STAGING,
  'POST /wardrobe/new/drafts/discard': MULTI_ADD,
  'POST /wardrobe/new/from-link': { api: 'importGarmentFromLink' },
  'POST /wardrobe/new/from-link/photo': FORM_STAGING,
  'POST /wardrobe/orders/:id/add': ORDER_MAIL,
  'POST /wardrobe/orders/:id/dismiss': ORDER_MAIL,

  // Wears, washes and away.
  // `worn=0` takes the day's wear off.
  'POST /wardrobe/:id/wear': { api: ['wearGarment', 'unwearGarment'] },
  // Days worn's Add and Remove, the same write on any past day.
  'POST /wardrobe/:id/wears': { api: ['wearGarment', 'unwearGarment'] },
  'POST /wardrobe/:id/washed': { api: 'washGarment' },
  'POST /wardrobe/:id/away': { api: 'setGarmentAway' },
  'POST /laundry': { api: 'washGarments' },
  // The washes' toast Undo: a token the page's answer carried.
  'POST /laundry/restore': {
    webOnly:
      'the toast Undo of a wash: the API and MCP washes offer none, as before',
  },
  'POST /today/wear': { api: 'wearOutfit' },

  // Outfits, styling and ideas.
  'POST /outfits': { api: 'createOutfit' },
  'POST /outfits/:id': { api: 'updateOutfit' },
  'DELETE /outfits/:id': { api: 'deleteOutfit' },
  'POST /outfits/:id/share': { api: 'shareOutfit' },
  'POST /outfits/:id/share/stop': { api: 'stopSharingOutfit' },
  'POST /outfits/:id/love': { api: 'reactToOutfit' },
  'POST /outfits/:id/love-and-choose': { api: 'loveOutfitAndChoosePieces' },
  'POST /outfits/:id/change': { api: 'reactToOutfit' },
  'POST /outfits/:id/dismiss': { api: 'reactToOutfit' },
  'POST /outfits/:id/undo': { api: 'reactToOutfit' },
  // A pick goes where its destination says (pickTo): saved or planned, an
  // entry's place (`replace`), a trip (POST /trips/{id}/outfits with the
  // garments). Styling's Save is a pick too, or with Include picks on a
  // slot write (createOutfit), or an edit (the outfit's PATCH); its
  // Shuffle and "Add row" are GETs (GET /ideas).
  'POST /styling': {
    api: [
      'pickOutfit',
      'replaceCalendarEntryOutfit',
      'addTripOutfit',
      'createOutfit',
      'updateOutfit',
    ],
  },
  'POST /outfits/ideas/pick': {
    api: ['pickOutfit', 'replaceCalendarEntryOutfit', 'addTripOutfit'],
  },
  'POST /outfits/ideas/avoid': { api: 'avoidGarmentPair' },
  'POST /outfits/ideas/allow': { api: 'allowGarmentPair' },
  'POST /outfits/ideas/feedback': { api: 'sendTemperatureFeedback' },

  // Saved looks (#22, #193d). The share confirmation's Save is POST
  // /inspiration (createLook's twin); a native client's own share sheet
  // posts there itself.
  'POST /inspiration': { api: 'createLook' },
  'POST /inspiration/link': { api: 'importLookFromLink' },
  'POST /inspiration/share': {
    webOnly:
      "the installed web app's share target: the service worker answers Android's post on the phone and the server's fallback writes nothing, answering a redirect (a native app's share sheet saves through createLook or importLookFromLink)",
  },
  'POST /inspiration/:id': { api: 'updateLook' },
  'POST /inspiration/:id/delete': { api: 'deleteLook' },
  'POST /inspiration/:id/photo': { api: 'replaceLookPhoto' },
  'POST /inspiration/:id/pieces': { api: 'addLookPiece' },
  'POST /inspiration/:id/pieces/:position': { api: 'updateLookPiece' },
  'POST /inspiration/:id/pieces/:position/delete': { api: 'deleteLookPiece' },
  'POST /inspiration/:id/pieces/:position/find': { api: 'findLookPiece' },
  'POST /inspiration/:id/recreate/outfit': { api: 'saveLookAsOutfit' },

  // The calendar, the week plan and selfies.
  'POST /calendar': {
    api: ['createCalendarEntry', 'replaceCalendarEntryOutfit'],
  },
  'POST /calendar/:id/delete': { api: 'deleteCalendarEntry' },
  'POST /calendar/:id/move': { api: 'moveCalendarEntry' },
  // Undo's post (#686): the page's toast carries the removed entry's fields;
  // a client restores by createCalendarEntry with what it just deleted.
  'POST /calendar/restore': {
    webOnly:
      'the toast Undo of a removal: a native client undoes with createCalendarEntry',
  },
  'POST /calendar/:id/worn': { api: 'setCalendarEntryWorn' },
  'POST /calendar/:id/selfie': { api: 'setCalendarEntrySelfie' },
  'POST /selfies/:id/delete': { api: 'deleteSelfie' },
  'POST /calendar/plan-week': { api: 'planWeek' },
  'POST /calendar/plan-week/:id/undo': { api: 'undoWeekPlan' },
  'POST /auth/profile/week': { api: 'saveWeekTemplate' },

  // Trips and packing; the destination is located from GET /weather/places.
  'POST /trips': { api: 'createTrip' },
  'POST /trips/:id': { api: 'updateTrip' },
  'DELETE /trips/:id': { api: 'deleteTrip' },
  'POST /trips/:id/destination': { api: 'setTripDestination' },
  'POST /trips/:id/outfits': { api: 'addTripOutfit' },
  'POST /trips/:id/outfits/:tripOutfitId': { api: 'moveTripOutfit' },
  'POST /trips/:id/outfits/:tripOutfitId/delete': {
    api: 'removeTripOutfit',
  },
  'POST /trips/:id/outfits/:tripOutfitId/wear': {
    api: 'wearTripOutfit',
  },
  'POST /trips/:id/items': { api: 'addTripItem' },
  'POST /trips/:id/items/copy': { api: 'copyTripItems' },
  'POST /trips/:id/items/packed': { api: 'setTripItemPacked' },
  'POST /trips/:id/items/:itemId/delete': { api: 'removeTripItem' },
  'POST /trips/:id/packed': { api: 'setTripGarmentPacked' },

  // "Ask your agent" (#1286): the asker's side; the ask is also the outbox's `request` kind.
  'POST /requests': { api: 'createAgentRequest' },
  'POST /requests/:id/withdraw': { api: 'withdrawAgentRequest' },
  'POST /requests/:id/seen': { api: 'markAgentRequestSeen' },
  'POST /housekeeping/:id/confirm': { api: 'confirmHousekeepingProposal' },
  'POST /housekeeping/:id/dismiss': { api: 'dismissHousekeepingProposal' },
  'POST /housekeeping/:id/merges/:item': { api: 'mergeHousekeepingPair' },

  // The wishlist (the agent's inbox).
  'POST /wardrobe/:id/choose': { api: 'decideWishlistPick' },
  'POST /wardrobe/:id/dismiss': { api: 'decideWishlistPick' },
  'POST /wardrobe/:id/undo': { api: 'decideWishlistPick' },
  'POST /wardrobe/:id/look-again': { api: 'decideWishlistPick' },
  // With `?proposal=` (#1384 C2), "Bought it" confirms the agent's bought proposal.
  'POST /wardrobe/:id/bought': {
    api: ['buyWishlistItem', 'buyHousekeepingProposal'],
  },
  'POST /wardrobe/:id/returned': { api: 'returnGarment' },
  'POST /wardrobe/wishlist/needs/:id/dismiss': { api: 'decideWishlistNeed' },
  'POST /wardrobe/wishlist/needs/:id/undo': { api: 'decideWishlistNeed' },
  'POST /wardrobe/wishlist/sessions/:id/set-aside': {
    api: 'decideStylingSession',
  },
  'POST /wardrobe/wishlist/sessions/:id/done': { api: 'decideStylingSession' },
  'POST /wardrobe/wishlist/sessions/:id/undo': { api: 'decideStylingSession' },
  'POST /wardrobe/wishlist/seen': { api: 'markWishlistSeen' },

  // Capsules.
  'POST /capsules': { api: 'createCapsule' },
  'POST /capsules/:id': { api: 'updateCapsule' },
  'DELETE /capsules/:id': { api: 'deleteCapsule' },
  'POST /capsules/:id/garments': { api: 'changeCapsuleMembers' },
  'POST /wardrobe/:id/capsules': { api: 'changeGarmentCapsules' },

  // Sizes, the style profile, the weather.
  'POST /auth/profile/sizes/measurements': { api: 'saveMeasurements' },
  'POST /auth/profile/sizes/unit': { api: 'setLengthUnit' },
  'POST /auth/profile/sizes/brands': { api: 'addBrandSize' },
  'POST /auth/profile/sizes/brands/:id': { api: 'updateBrandSize' },
  'POST /auth/profile/sizes/brands/:id/delete': { api: 'deleteBrandSize' },
  'POST /auth/profile/style': { api: 'saveStyleProfile' },
  'POST /auth/profile/style/rules': { api: 'addOutfitRule' },
  'POST /auth/profile/style/rules/:id/delete': { api: 'deleteOutfitRule' },
  'POST /weather/home': { api: 'setWeatherHome' },
  'POST /weather/home/clear': { api: 'clearWeatherHome' },
  'POST /weather/here': { api: 'setWeatherHere' },
  'POST /weather/here/clear': { api: 'clearWeatherHere' },
  'POST /weather/unit': { api: 'setTemperatureUnit' },
  'POST /weather/feedback': { api: 'sendTemperatureFeedback' },
  'POST /weather/offset/reset': { api: 'resetTemperatureOffset' },

  // Sharing admin.
  'POST /wardrobe-share/create-invite-link': SHARING_ADMIN,
  'POST /wardrobe-share/invite/:token/accept': SHARING_ADMIN,
  'POST /wardrobe-share/invite/:token/decline': SHARING_ADMIN,
  'POST /wardrobe-share/:id/remove': SHARING_ADMIN,
  'POST /wardrobe-share/:id/view-only': SHARING_ADMIN,

  // The browser's plumbing.
  'POST /push/subscribe': WEB_PUSH,
  'POST /push/unsubscribe': WEB_PUSH,
  'POST /push/test': WEB_PUSH,
  'POST /push/reminders': WEB_PUSH,
  'POST /push/reminders/form': WEB_PUSH,
  'POST /metrics/vitals': BROWSER_TELEMETRY,
  'POST /errors/client': BROWSER_TELEMETRY,
};

const AGENT_ROUND = {
  agentOnly:
    'the agent’s suggestion round: what the agent proposes carries its token, and the owner decides it in the inbox',
} as const;

const HOUSEKEEPING = {
  agentOnly:
    "the agent's proposal; the owner confirms or dismisses it on the proposal's page",
} as const;

const AGENT_REQUEST = {
  agentOnly: "an agent's side; the owner's app never claims",
} as const;

/**
 * The rows a tool's write stamps with the calling token (#682,
 * src/web/write-origin.ts): `outfit` (outfit.proposed_by_token_id),
 * `calendarEntry` (outfit_calendar planned_by 'agent' + its token),
 * `tripOutfit`, `garment` (garment.suggested_by_token_id), `requestClaim`
 * and `requestAnswer` (agent_request.claimed_by_token_id, answered_by_token_id),
 * `housekeepingProposal` (housekeeping_proposal.token_id, #1384).
 */
export type Stamped =
  | 'outfit'
  | 'calendarEntry'
  | 'tripOutfit'
  | 'garment'
  | 'requestClaim'
  | 'requestAnswer'
  | 'housekeepingProposal'
  | 'capsule';

/**
 * What a writing tool leaves of the agent: the rows it stamps (each with a
 * scenario in test/integration/mcp-attribution.spec.ts, which fails one
 * that writes no stamp, and a `none` tool that writes one), why it stamps
 * nothing, or the agent's round, whose provenance is its own (mcp-agent.spec.ts).
 */
type Attribution =
  | { readonly stamps: readonly Stamped[] }
  | { readonly none: string }
  | { readonly agentRound: true };

export type McpWrite = ToolParity & { readonly attribution: Attribution };

const EDITS = {
  none: 'an edit of what exists: who made it does not change',
} as const;
const RECORDS = {
  none: "the person's record (a wear, a wash, where a piece is): never the agent’s choice",
} as const;
const AGENT = { agentRound: true } as const;

/** Every MCP tool with `writes: true`, by name (src/web/mcp/tools/). */
export const MCP_WRITES: Readonly<Record<string, McpWrite>> = {
  // Its photoUrl (#1440) is the photo upload's change, by a link; its
  // repair (#1501) the repair log's entry.
  update_garment: {
    api: ['updateGarment', 'replaceGarmentPhoto', 'logGarmentRepair'],
    attribution: EDITS,
  },
  add_garment_copy: { api: 'addGarmentCopies', attribution: EDITS },
  add_garment_from_link: {
    api: 'importGarmentFromLink',
    attribution: { stamps: ['garment'] },
  },
  // Its closet and wishlist garments are the API's create; a suggestion is
  // the agent's round, as suggest_garment's (#1441).
  create_garment: {
    api: 'createGarment',
    attribution: { stamps: ['garment'] },
  },
  create_outfit: {
    api: ['createOutfit', 'updateOutfit'],
    attribution: { stamps: ['outfit', 'calendarEntry'] },
  },
  schedule_outfit: {
    api: ['createCalendarEntry', 'replaceCalendarEntryOutfit'],
    attribution: { stamps: ['calendarEntry'] },
  },
  pick_outfit: {
    api: 'pickOutfit',
    attribution: { stamps: ['outfit', 'calendarEntry'] },
  },
  unplan_outfit: {
    api: ['deleteCalendarEntry', 'removeTripOutfit'],
    attribution: { none: 'takes back what an agent planned: no row is left' },
  },
  mark_worn: {
    api: ['setCalendarEntryWorn', 'wearGarment', 'unwearGarment'],
    attribution: RECORDS,
  },
  mark_washed: { api: 'washGarments', attribution: RECORDS },
  set_garment_away: { api: 'setGarmentAway', attribution: RECORDS },
  // Its undo (#1501) is the calendar's Undo.
  plan_week: {
    api: ['planWeek', 'undoWeekPlan'],
    attribution: {
      none: "the week planner's choice (auto), whoever pressed the button: its re-plan may still swap it",
    },
  },
  add_inspiration: {
    api: 'importLookFromLink',
    attribution: { none: "a saved look is the owner's own library" },
  },
  set_inspiration_pieces: { api: 'setLookPieces', attribution: EDITS },
  // A capsule it creates by name (capsuleName, #1454) carries the token.
  set_capsule_membership: {
    api: 'changeCapsuleMembers',
    attribution: { stamps: ['capsule'] },
  },
  // A newTrip is POST /trips, its extras the extras' POST (#1493), a place
  // with tripId the destination's PUT (#1501).
  plan_trip_outfit: {
    api: ['addTripOutfit', 'createTrip', 'addTripItem', 'setTripDestination'],
    attribution: { stamps: ['tripOutfit', 'outfit'] },
  },
  // A styling session (#1359): the owner's side is the session actions (PR B1).
  start_session: { ...AGENT_ROUND, attribution: AGENT },
  create_option_group: { ...AGENT_ROUND, attribution: AGENT },
  suggest_garment: { ...AGENT_ROUND, attribution: AGENT },
  // The agent's own round (#1358): the owner's side is Undo, the decisions' routes.
  withdraw_suggestion: { ...AGENT_ROUND, attribution: AGENT },
  // The agent retires its own open session (#1383): the owner's side is the session's Undo.
  withdraw_session: { ...AGENT_ROUND, attribution: AGENT },
  update_need: { ...AGENT_ROUND, attribution: EDITS },
  suggest_outfit: { ...AGENT_ROUND, attribution: AGENT },
  finish_round: { ...AGENT_ROUND, attribution: AGENT },
  claim_agent_request: {
    ...AGENT_REQUEST,
    attribution: { stamps: ['requestClaim'] },
  },
  answer_agent_request: {
    ...AGENT_REQUEST,
    attribution: { stamps: ['requestAnswer'] },
  },
  propose_housekeeping: {
    ...HOUSEKEEPING,
    attribution: { stamps: ['housekeepingProposal'] },
  },
};
