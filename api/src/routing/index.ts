// Route optimization: reusable pieces. Import from here.
//   travelMatrix / estimateMatrix   truck travel time + distance between N points (HERE Matrix v8, cached; estimate fallback)
//   optimizeSequence / evaluateSequence   one truck's best stop order (windows, service, precedence, HOS, locked stops)
//   solveRoutes / evaluateRoute     many trucks, one day (VRPTW: capacity, shift end, hours; unassigned with reasons)
//   tripCost / pickRoute / routeOptions / fuelPriceFor   fuel- and toll-aware route choice
export { estimateMatrix, estimatePair, haversineM, travelMatrix, type LatLng, type MatrixResult } from './matrix';
export {
  EXACT_LIMIT, REASON_TEXT, WEIGHTS, evaluateRoute, evaluateSequence, optimizeSequence, solveRoutes,
  type Job, type Matrix, type SeqStop, type SequenceInput, type SequenceResult, type Vehicle, type VrpInput, type VrpResult,
} from './solver';
export { fuelPriceFor, pickRoute, rankOptions, routeOptions, tripCost, type CostRates, type RawRoute, type RouteOption } from './cost';
export { ROUTING_DEFAULTS, RoutingError, routingSettings, routingStatus, type RoutingSettings } from './config';
export { costRates, previewStopOrder, stopOrderPatch } from './stop-order';
export { availableTrucks, commitPlan, dayView, getPlan, parseStopsCsv, planDay } from './day';
export { lastSeen, loadStops, visitedKeys } from './places';
export { FEATURE, registerRouting, registerRoutingPublic, routingErrorOf } from './routes';
