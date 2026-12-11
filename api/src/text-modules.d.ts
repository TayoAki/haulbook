// Data files bundled as text (import x from '../ifta-rates/2026Q3.csv' with { type: 'text' }).
declare module '*.csv' {
  const text: string;
  export default text;
}
