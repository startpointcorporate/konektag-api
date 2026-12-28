// Existing orders without a relay flag were created on DEV.
export function bookingOrigin(context: {publicWeb?:boolean; design?:boolean}) {
  if (context.publicWeb) return 'https://www.konektag.eu';
  return context.design ? 'https://design.konektag.eu' : 'https://dev.konektag.eu';
}
