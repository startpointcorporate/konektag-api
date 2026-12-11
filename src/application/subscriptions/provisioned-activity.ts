// Keep the values aligned with ERPNext Industry Type and the IT provisioner.
const activityByItem: ReadonlyMap<string, string> = new Map([
  ['REST-SOCLE', 'Restaurant'],
  ['FLEET-SOCLE', 'Transportation'],
  ['CRM-SOCLE', 'Service'],
]);

export function provisionedActivity(itemCode: string, declaredActivity: string): string {
  return activityByItem.get(itemCode) ?? declaredActivity;
}
