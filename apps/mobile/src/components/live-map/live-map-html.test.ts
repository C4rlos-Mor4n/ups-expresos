import { LIVE_MAP_HTML } from "./live-map-html";

describe("LIVE_MAP_HTML", () => {
  it("escapa los textos que van como HTML (nombres de parada y etiquetas)", () => {
    const start = LIVE_MAP_HTML.indexOf("function esc(");
    const end = LIVE_MAP_HTML.indexOf("\n", start);
    const esc = new Function(`${LIVE_MAP_HTML.slice(start, end)}; return esc;`)() as (s: unknown) => string;
    expect(esc(`<img src=x onerror="a('b')">&`)).toBe("&lt;img src=x onerror=&quot;a(&#39;b&#39;)&quot;&gt;&amp;");
  });

  it("carga Leaflet con integridad y no revienta si el CDN falla", () => {
    expect(LIVE_MAP_HTML).toContain('integrity="sha256-20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo="');
    expect(LIVE_MAP_HTML).toContain("typeof L==='undefined'");
    expect(LIVE_MAP_HTML).toContain("tileerror");
  });

  it("no incluye el enlace de atribución de Leaflet (evita navegar fuera del mapa)", () => {
    expect(LIVE_MAP_HTML).toContain("attributionControl:false");
    expect(LIVE_MAP_HTML).toContain("prefix:false");
  });
});
