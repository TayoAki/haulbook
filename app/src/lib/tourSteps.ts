// First-visit tour steps (Mobbin MD §7, HubSpot). Plain data so tests can read it without React Native.
export type TourIcon = 'sunny-outline' | 'grid-outline' | 'receipt-outline' | 'chatbubble-ellipses-outline' | 'map-outline' | 'bus-outline' | 'git-network-outline';
export interface Step { icon: TourIcon; title: string; body: string; href?: string; go?: string }

export const OFFICE_TOUR: Step[] = [
  { icon: 'sunny-outline', title: 'Today is your to-do list', body: "Pickups and deliveries for today, extra charges to approve, paperwork that came in and what's ready to bill. Start your day here." },
  { icon: 'grid-outline', title: 'Dispatch: drag a load onto a driver', body: 'Each row is a driver and each column a day. Day totals sit in the headers, and the week for each driver sits under the name.', href: '/dispatch', go: 'Open Dispatch' },
  { icon: 'receipt-outline', title: 'Billing: send packets in one go', body: 'Loads land in Ready once the rate con, signed POD and extras are in. Click one to preview the packet, then send or export them together.', href: '/billing', go: 'Open Billing' },
  { icon: 'chatbubble-ellipses-outline', title: 'Tell us what to fix', body: 'The Feedback button is on every screen. It includes the screen you were on, so you can just say what went wrong.' },
];
export const TRACK_TOUR: Step[] = [
  { icon: 'map-outline', title: 'The map shows every truck', body: 'Location comes from your ELD or from drivers on duty in the HaulBook app, whichever is newer. Tap a truck for its trail and a link to share.' },
  { icon: 'bus-outline', title: 'Add trucks and drivers', body: 'Your plan includes 3 trucks. Each truck you add after that is $9 a month, and HaulBook asks before adding it.', href: '/trucks', go: 'Open Trucks' },
  { icon: 'git-network-outline', title: 'Plan the day in Routes', body: 'Paste a list of addresses with time windows. HaulBook orders the stops for each truck, then you can export or print them.', href: '/routes', go: 'Open Routes' },
  { icon: 'chatbubble-ellipses-outline', title: 'Tell us what to fix', body: 'The Feedback button is on every screen. It includes the screen you were on.' },
];

