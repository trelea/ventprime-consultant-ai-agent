// Single source of truth for prices used in prompt rules.
// The same values are published in docs/{ro,ru,en}/{services,faq,edge-cases}.md;
// `npm run check:kb` (scripts/check-kb-prices.ts) fails CI if they drift.
export const PRICES = {
  /** Valve fitted into an existing compatible hole, no extra drilling. */
  existingHoleMdl: 800,
  /** New drilling + standard valve, other materials (from-price). */
  newDrillingFromMdl: 1500,
  /** New drilling + standard valve, concrete/reinforced concrete (<=50cm). */
  concreteMdl: 1800,
  /** Standard room system: 2 valves per room, from-price. */
  roomTwoValvesFromMdl: 3000,
  /** Gas-boiler opening: standard 110mm valve in existing compatible hole. */
  gasExistingHoleMdl: 800,
  /** Gas-boiler opening: drilling the wall + standard valve. */
  gasNewDrillingMdl: 1500,
  /** Optional ozone room treatment. */
  ozonePerRoomMdl: 750,
} as const;
