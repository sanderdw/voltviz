/** Draw once per drop. Re-rolling inside findIndex can miss every camera. */
export function pickDropShot(
  shots: readonly { name: string }[], names: readonly string[], current: number, roll = Math.random(),
): number {
  const name = names[Math.floor(roll * names.length)];
  const index = shots.findIndex(shot => shot.name === name);
  return index < 0 ? current : index;
}
