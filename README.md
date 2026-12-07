# ZKnife

ZKnife cuts STL or OBJ models along finite SVG centerlines projected through their XY footprint. A streaming floating-point cutter preserves unchanged source facets and reconstructs only affected boundaries. Geometry stays local in a browser worker; there is no upload service. Cutting requires the Origin Private File System (OPFS) and Web Locks; WebGPU is optional.

## Run

Use Node `^20.19.0 || >=22.12.0` and install dependencies from the repository root:

```sh
npm install
npm run dev
```

Deploy to Cloudflare Workers at `z-knife.cybr.org` with `npx wrangler login` followed by `npm run deploy`. The `cybr.org` zone must be active in the selected Cloudflare account; Wrangler provisions the custom domain. For CI, authenticate Wrangler with a Cloudflare API token and account ID.

Choose an STL or OBJ and enter the printer bed width and depth in millimeters. Model units are interpreted as millimeters. Under **Model**, set the desired X width and Y height; the aspect-ratio lock links them, while Z depth stays unchanged. Resizing keeps the model's XY center fixed and applies to the cut and exported STL files. Models initially face the camera along the Z axis, with positive Y up; orbit to inspect other sides. Choose a shape and rotation, then cut the model. To use custom paths instead, select **SVG file** as the shape and choose an SVG; it is applied immediately. The SVG viewBox is fitted proportionally to the model's XY bounds, centered, and Y-inverted. Under **Advanced settings → Position & scale**, adjust model-space offsets and uniform scale, or use the viewport handles; scale pivots around the model center.

Drag the divider beside the sidebar to resize it. The focused divider also supports arrow keys, Home, and End. The sidebar width is saved in the browser for future sessions.

Preparation produces the knife overlay used by Cut. Changing any applied input invalidates previous downloads immediately. Results belong to one model/revision, so a late worker response cannot restore an obsolete export. After cutting, regions animate to 5% spacing; the workspace view control switches between the source and cut regions. Use the region panel to export regions or adjust their spacing without rearranging them. Each region row has controls to show or hide, isolate, and export that region. Toggle isolation again to restore the previous visibility. Selecting a region animates it into an inspection view against a dimmed, blurred background; drag to rotate it and scroll to zoom. Click the selected region, click the background, or press Escape to return. Reduced-motion settings disable the transitions. Showing, hiding, isolating, and spacing regions does not change their downloaded coordinates.

Choose a square, maximum-area rectangle, equilateral triangle, isosceles right triangle, 60° rhombus, or regular hexagon from the illustrated pattern picker. Each complete cell fits within the entered bed width and depth at the selected rotation, with the same XY orientation on the bed. Rectangles use the largest fitting area; the other shapes use the largest fitting side length. Bed dimensions default to 180 × 180 mm and are saved in the browser for future sessions. Cells at the model boundary may be partial. Changing pattern settings resets its offset and scale; enlarging the pattern afterward can make pieces exceed the bed. The default clearance is 0.1 mm; change it under **Advanced settings**.

Model decoding runs in a worker and reads the selected file in bounded batches. The viewport displays every source triangle in non-indexed float32 chunks, so preview memory and rendering cost grow with model size. Cutting reads the original file, not the preview, and writes operation-scoped files in browser private storage.

Cut walls use the same float32-representable boundary coordinates as the source fragments. If a wall cannot be constructed, the cut continues without that wall and warns which regions may be cracked. Global mesh validation and volume measurements are not performed during normal cuts.

The measured default uses CPU classification with batches up to 1,048,576 triangles. Internal benchmark options also provide conservative WebGPU classification and simple clipping; ambiguous boundaries use the CPU. On the measured Apple M2, WebGPU did not improve both zero-width and clearance cuts by 5%, so it is not selected automatically. This result is device-specific.

OBJ import accepts indexed faces, including negative indices and simple planar concave polygons; materials, texture coordinates and normals do not affect geometry. Face indices must refer to vertices already defined. Nonplanar or self-intersecting polygons, unsupported point/line/curve/surface geometry and lines over 8 MiB are rejected.

## Cutting semantics

- **Clearance 0:** a zero-thickness finite knife partitions material without removing it. Endpoints are never extended into infinite XY cutting planes.
- **Positive clearance:** remove material within `clearance / 2` of the finite centerlines, using bevel joins and flat butt caps. SVG stroke width and fill do not define this width.
- **Statuses:** `cut` means a seam or material removal was found; `unchanged` means neither was found; `removed-all` means no output remains.
- **Path outcomes:** `cut` indicates a detected boundary; `outside` indicates no clipped path; `not-evaluated` means no cut was confirmed.
- **Cut regions:** each download represents a retained planar region, not necessarily one connected 3D component. A file may contain disconnected solids or cavity shells; finite knives can disconnect material without changing its planar region.

The default path tolerance is `0.05 mm`. When the model is resized, its X/Y coordinates and cutting bounds are rounded to STL float32 precision before cutting. Generated intersections are rounded consistently along their cutting sheets and snapped to nearby shared junctions before local triangulation; features below float32 resolution can merge. Thin fragments near a cutting boundary can use the boundary's region labels for classification, and coincident sheet constraints at shared junctions are routed by adjacent region. Cap junctions reuse coincident source edges. Resolved snaps, merges, and degenerate triangles are reported as workload counters. Without model resizing, exported coordinates remain in the original model coordinates. Unresolved seams or coordinates outside STL's representable range still fail with a coded error.

## Supported SVG contract

Supported primitives are `line`, `polyline`, `polygon`, sharp-cornered `rect`, and `path`. Path commands are `M/L/H/V/Z/C/S/Q/T/A`, including relative forms and multiple subpaths. Affine group/element transforms are resolved before model-space curve flattening. Circles and ellipses can be expressed using SVG arc path commands; native `circle`/`ellipse` elements are not supported.

Mathematically exact quadrants of certified axis-diameter arcs are evaluated algebraically before the complete affine transform. This avoids trigonometric residues becoming tiny canonical constraints; genuine near-quadrant angles and nonzero source patches are not snapped or discarded.

Hidden geometry and definition-only subtrees do not cut. Presentation fills/colors/stroke widths do not alter knives. Malformed XML/path grammar and visible unsupported geometry fail explicitly rather than silently dropping part of a drawing. Nested SVG viewports, rounded rectangles, CSS stylesheets (including styles in definitions), stylesheet processing instructions, `use`, clipping/masking, DTDs, and custom entity declarations are unsupported. Ordinary predefined/numeric XML entities are decoded. Inline `display` and `visibility` are respected.


## Architecture and dependencies

- `prepareCut(...)` resolves a cloneable floating-point snapshot of the finite graph, regions, tolerances and clearance contours.
- `runDirectCut({ file, spec, ... })` streams source facets, copies unaffected records, splits affected facets, stitches local seams and writes one binary STL per retained region. Optional exhaustive diagnostics run before publication.
- OPFS stores operation-scoped temporary data and results; Web Locks protect active sessions from cleanup. Published outputs cross the worker boundary as cloneable `File` snapshots, not filesystem handles. CPU classification is the measured default; explicit WebGPU runs use bounded conservative classification and clipping.
- `cdt2d@1.0.0`, `robust-predicates@3.0.3`, `box-intersect@1.0.2`, and `fast-xml-parser@5.10.1` support the remaining geometry, intersection, and SVG utilities. Three.js `0.185.1` renders the preview; Vite `8.2.1` builds the application.

The documents [geometry strategy](docs/geometry-strategy.md) and [implementation gates](docs/plan.md) are historical notes on the previous algorithm, not the current input or execution contract.

## Limits and verification

The default path checks structural input validity, finite vertices, affected geometry, local seam closure and serialized STL structure. When a cap cannot be constructed, the affected regions are exported with a warning and may have open or missing walls. This is not a global proof that output is watertight, nonintersecting, or physically connected. Exhaustive diagnostics validate each output and cross-region geometry, but are not a repair operation. Some valid geometry with ambiguous finite endpoints, junctions or coplanar ownership can still be rejected. Features smaller than float32 precision may merge during STL serialization.

The default resource contract is a **2 GiB estimated worker budget**, not a measured browser or device memory ceiling. Requested GPU buffer capacity and temporary-file bytes are reported separately from estimated worker memory. Exceeding a reservation fails `RESOURCE_LIMIT` without publishing partial results. Cut-region previews are not subject to a fixed size limit, but large models require sufficient browser and GPU memory.

Run `npm test` for geometry and worker-protocol tests, and `npm run build` for the web application. Open `/browser-tests/` in a browser with OPFS and Web Locks to run production-worker scenarios. Large operations require temporary storage; synthetic benchmarks do not establish performance or correctness for a particular untested model.

The internal worker cut protocol accepts `profile: true` for benchmark runs. Its profile records inclusive stage elapsed times, measured triangle visits and available CPU, OPFS, upload-enqueue, GPU timestamp and readback-wait metrics; unavailable measurements are `null`. GPU timestamps require `timestamp-query` support. Upload enqueue and readback wait are not physical transfer timings, and requested GPU capacity is not measured VRAM. Normal UI cuts do not enable profiling.
