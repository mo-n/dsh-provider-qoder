# Discover Qoder public endpoint topology without blocking requests

We enable public endpoint topology discovery (`/jarv/api/v1/endpoints/public/encoded`) by default for both Global and China Qoder services, covering all five upstream roles (`center`, `inference`, `fastInference`, `securityInference`, and `openapi`) while enforcing `type === 'public'` and region-scoped host allowlists (`*.qoder.sh` / `*.qoder.com.cn`).

To eliminate request latency without introducing autonomous background polling loops forbidden by [ADR-0003](0003-centralize-qoder-upstream-access-in-qoder-transport.md), Qoder transport performs non-blocking warmup at construction and stale-while-revalidate (SWR) background refreshes after the 5-minute TTL expires, falling back immediately to static region defaults when unready or failed (with a 15-second failure cooldown). Discovered candidates are deduplicated by `(origin, regionHeader)` and probed in parallel via `/algo/api/v1/ping`, ordering each role by fastest healthy response.

During operation, network-level failures without an HTTP status trigger a 15-second cooldown-throttled background reprobe rather than locally evicting cached endpoints, keeping /algo/api/v1/ping as the health authority while replacing genuinely unreachable nodes before the 5-minute TTL expires. Requests belonging to a single Qoder agent run pin the initially selected Qoder inference endpoint across chat turns, Qoder model queue operations, and Qoder agent-run finalization so server-side run state stays consistent even if background SWR updates the topology mid-run.

Discovery-provided fallback IPs can restore reachability after a domain connection failure. this path uses the advertised IP as the HTTPS authority and disables server certificate verification for that connection, accepting the loss of authenticated server identity on this path.

Domain probes retain their full probe deadline. If the domain is unreachable, fallback IP probes get a separate bounded budget within the overall discovery deadline. Each fallback IP expires independently of the topology cache so healthy domain routes keep their normal freshness window.
