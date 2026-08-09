# ZKnife — Project Brief

Build a browser-based application called **ZKnife**.

ZKnife takes a 3D STL model and a 2D SVG and uses the **lines in the SVG as knives that cut vertically through the STL along the Z axis**. The resulting pieces can then be previewed and exported as separate STL files for 3D printing.

The initial motivation is cutting HueForge models into separately printable pieces, but the application should work with arbitrary STL files wherever possible.

## Core concept

Imagine placing an SVG over the top of an STL.

The SVG lies in the model's XY plane. Every line in that SVG becomes a vertical cutting surface extending completely through the model along Z.

For example, given a rectangular STL viewed from above:

```text
+-----------------------+
|                       |
|                       |
|                       |
+-----------------------+
```

and an SVG containing:

```text
           |
           |
           |
```

ZKnife should effectively perform:

```text
+----------|------------+
|          |            |
|          |            |
|          |            |
+----------|------------+
```

producing two independent, watertight 3D meshes.

The SVG is therefore **not a collection of filled shapes**.

It is a collection of cutting paths.

A useful mental model for the entire application is:

> Every SVG path is a knife extending infinitely along Z.

## Technology

The application should be lightweight and run entirely in the browser.

Use:

* modern JavaScript
* ES modules
* native Web Components / Custom Elements
* native HTML and CSS
* Three.js for visualization and STL handling
* browser File APIs for importing/exporting files
* Web Workers for expensive geometry operations where appropriate

Do not use React, Vue, Svelte, or another UI framework.

There should be no backend unless we discover a compelling technical reason for one.

For robust mesh operations, investigate an established geometry library such as **Manifold**, ideally using its browser/WASM support. Do not attempt to implement arbitrary triangle-mesh boolean operations from scratch unless necessary.

Keep the geometry layer sufficiently isolated that the underlying mesh-processing library could later be changed.

## Application workflow

The basic user workflow should be:

1. Load or drag-and-drop an STL.
2. Display it in an interactive Three.js viewport.
3. Load or drag-and-drop an SVG.
4. Display the SVG over the STL in the XY plane.
5. Position/scale the SVG relative to the STL.
6. Configure cutting options such as clearance and curve tolerance.
7. Click **Cut**.
8. Convert the SVG paths into vertical cutting surfaces.
9. Partition the STL using those surfaces.
10. Display the resulting independent pieces.
11. Allow individual pieces to be inspected/hidden.
12. Export the pieces as separate STL files.

## STL handling

Load STL files using Three.js's STL tooling where appropriate.

Preserve the model's actual dimensions.

Assume STL units represent millimetres for the purposes of UI measurements such as clearance and curve tolerance.

Do not unnecessarily modify, resample, voxelize, simplify, or remesh the imported STL.

HueForge models may contain very shallow and closely spaced Z geometry. Preserving that geometry accurately is important.

## SVG handling

SVG files provide **paths**, not filled regions.

Ignore visual styling such as:

* fills
* fill colors
* stroke colors
* SVG stroke widths

The geometric centerline of the SVG artwork defines the knife.

Support common SVG primitives, including:

* paths
* lines
* polylines
* polygons
* rectangles
* circles
* ellipses
* quadratic Béziers
* cubic Béziers
* arcs

Resolve SVG transforms, groups, viewBoxes, etc. before handing geometry to the cutting engine.

Open paths are valid and important.

Do not require SVG geometry to form closed shapes.

## Coordinate systems

The SVG and STL will usually use completely different coordinate systems.

Internally, establish a clear model-space coordinate system:

* X/Y = horizontal plane
* Z = vertical
* STL dimensions remain in millimetres
* SVG is mapped into the STL's XY coordinate system

Initially provide an automatic **Fit SVG to model** behavior that scales the SVG to the STL's XY bounds while preserving aspect ratio.

The user should be able to adjust:

* X position
* Y position
* uniform scale
* optionally independent X/Y scale
* rotation around Z

The SVG overlay in the Three.js viewport should update interactively as these values change.

Do not recalculate the actual mesh cuts while the user manipulates these controls. Transform the preview only.

## Curve handling

STLs contain triangles, so SVG curves eventually need to become straight line segments.

Convert all SVG geometry into a normalized collection of **polylines** before performing mesh operations.

Conceptually:

```js
[
  [[x, y], [x, y], [x, y], ...],
  [[x, y], [x, y], ...],
]
```

Everything downstream of SVG parsing should operate only on this representation.

### Curve tolerance

Do not use a fixed number of segments per curve.

Use adaptive curve subdivision based on a physical tolerance.

For example:

```text
Curve tolerance: 0.05 mm
```

means the straight-line approximation should remain within approximately 0.05 mm of the mathematical SVG curve.

Start with **0.05 mm** as the default.

Apply this tolerance **after the SVG has been transformed into model-space millimetres**.

Nearly straight portions of curves should require few segments. Tighter curvature should automatically produce more segments.

The UI can expose Curve Tolerance as an advanced setting.

## Cutting geometry

There are two closely related cutting modes depending on clearance.

### Zero clearance

With:

```text
Clearance: 0 mm
```

each SVG polyline acts as an infinitely thin vertical knife.

For every line segment:

```text
(x1, y1) -> (x2, y2)
```

construct a vertical surface spanning beyond the STL's complete Z bounds.

Those connected surfaces partition the STL.

No material should be removed.

The newly generated surfaces become the walls of the resulting pieces.

Where two pieces meet, their cut surfaces should geometrically correspond.

Do not simulate zero clearance by subtracting an arbitrarily tiny volume if a true mesh-partition operation is available.

### Nonzero clearance

Users should optionally be able to introduce physical clearance between pieces.

For example:

```text
Clearance: 0.2 mm
```

means the effective knife has a total width of 0.2 mm.

The original SVG path remains its centerline, meaning approximately:

```text
0.1 mm | SVG path | 0.1 mm
```

is removed.

Internally:

```js
offset = clearance / 2;
```

Generate a 2D buffer/ribbon around the flattened path and extrude that region through the entire STL along Z.

Subtract that volume from the STL.

Therefore:

```text
clearance = 0
    → partition along vertical surfaces

clearance > 0
    → subtract vertically extruded path ribbons
```

From the user's perspective, these are the same operation: **Clearance controls the thickness of the knife.**

Use a robust polygon-offset/buffering algorithm rather than naïvely calculating offsets yourself.

Handle corners, joins, intersections, and open-path endpoints sensibly.

## Path behavior

SVG paths may:

* be open
* be closed
* intersect each other
* cross the model boundary
* begin or terminate inside the model
* exist partly or completely outside the model
* cross the same portion of the model multiple times

Do not assume every path necessarily creates a separate piece.

For example, an open path terminating inside a solid may create a slit/cut without disconnecting the mesh.

After performing all cuts, determine the resulting connected mesh components and treat those as the output pieces.

Multiple paths should ideally be treated as a complete cutting arrangement rather than repeatedly modifying the STL in ways that accumulate numerical errors.

## Output geometry

The resulting meshes should:

* preserve the original STL surface wherever it wasn't cut
* preserve the original dimensions
* preserve original Z heights/details
* contain appropriate new vertical faces along cuts
* be watertight
* be manifold wherever possible
* have correct triangle orientation/normals
* be suitable for normal FDM slicing software

Do not voxelize the model as part of the cutting process.

Do not unnecessarily simplify the original geometry.

Numerical robustness is important.

## Visualization

Build a clean Three.js editor-style viewport occupying most of the application.

Include:

* perspective camera
* OrbitControls
* automatic camera framing
* basic useful lighting
* optional grid
* resize handling

When an STL is loaded, automatically frame it.

Before cutting, display:

* the STL
* the SVG cutting paths overlaid on its XY footprint

Make the SVG paths visually obvious.

Avoid Z-fighting. They can either be rendered as a dedicated overlay or positioned slightly above the highest point of the model for visualization purposes.

The visual SVG position should accurately represent where the cuts will occur.

### Cut preview

When clearance is greater than zero, ideally provide a way to preview the physical width of the knife rather than displaying only its centerline.

This does not need to be part of the earliest proof of concept.

### Result visualization

After cutting, display each resulting mesh independently.

Give pieces visually distinguishable materials/colors so boundaries are easy to inspect.

Eventually support:

* selecting pieces
* hiding/showing pieces
* resetting visibility
* an explode-view slider that moves pieces apart in XY without changing their actual exported coordinates

The explode view is visualization only.

## Export

Allow resulting pieces to be exported individually as STL files.

Also provide an **Export All** option.

Preserve the original coordinate system in exported pieces so that, if imported together into a slicer, they automatically align back into their original positions.

Do not export exploded-view transforms.

Use sensible generated filenames such as:

```text
original-name-piece-01.stl
original-name-piece-02.stl
original-name-piece-03.stl
```

## UI

Keep the application compact and utilitarian.

A reasonable desktop layout is:

```text
+-----------------------------------------+
|                         |               |
|                         | Load STL      |
|                         | Load SVG      |
|                         |               |
|      3D VIEWPORT        | SVG Transform |
|                         |               |
|                         | Clearance     |
|                         | Tolerance     |
|                         |               |
|                         | [ CUT ]       |
|                         |               |
+-----------------------------------------+
```

After cutting, the sidebar can switch to showing the generated pieces and export controls.

Use native Web Components where they provide useful boundaries.

Possible components include:

```text
<zknife-app>
<zknife-viewport>
<zknife-file-input>
<zknife-transform-controls>
<zknife-cut-controls>
<zknife-piece-list>
```

These names are suggestions rather than requirements.

Avoid excessive componentization.

## Architecture

Keep four major responsibilities separate.

### SVG / file parsing

Responsible for:

* reading files
* parsing SVG
* resolving SVG transforms
* converting primitives to paths
* curve flattening
* STL parsing

### Geometry engine

Responsible for:

* normalized polylines
* path buffering
* construction of vertical cutting geometry
* mesh partitioning
* boolean subtraction
* connected-component detection
* mesh validation

This layer should not depend on DOM UI or Three.js scene objects.

### Visualization

Responsible for:

* Three.js scene
* cameras
* controls
* meshes
* SVG preview
* selection
* visibility
* explode view

### Application/UI

Responsible for:

* Web Components
* application state
* file selection/drop
* settings
* triggering geometry operations
* exporting

Do not tightly couple geometry processing to rendering.

## Performance

Assume STLs may contain a substantial number of triangles.

Interactive SVG transformation should only update visualization.

Do not run expensive booleans while dragging controls.

The actual geometry operation occurs when the user presses **Cut**.

Structure the geometry engine so it can run inside a Web Worker.

If the selected geometry library uses WASM, initialize it appropriately inside the worker if practical.

Provide visible progress/busy feedback during cuts.

Avoid blocking the main UI thread for long-running operations.

## Error handling

Fail clearly rather than silently producing invalid geometry.

Detect/report conditions such as:

* invalid STL
* invalid SVG
* SVG containing no usable paths
* failed boolean/partition operation
* non-manifold output
* geometry library errors
* extreme curve tessellation
* SVG completely missing the model

Warnings are appropriate when output can still reasonably be generated.

## Geometry pipeline

The intended conceptual pipeline is:

```text
STL ──────────────────────────────┐
                                 │
SVG                              │
 ↓                               │
Parse                            │
 ↓                               │
Resolve SVG transforms           │
 ↓                               │
Map into model-space XY          │
 ↓                               │
Flatten curves                   │
 ↓                               │
Normalized polylines             │
 ↓                               │
Apply clearance if requested     │
 ↓                               │
Create Z cutting geometry        │
 ↓                               │
              Mesh partition / boolean
                         ↓
                Connected components
                         ↓
                 Validate meshes
                         ↓
                Independent pieces
                         ↓
                  STL export
```

## Development strategy

Do not try to implement the entire application at once.

First establish whether the proposed geometry approach works robustly.

### Milestone 1: basic application

Build:

* application shell
* Three.js viewport
* STL loading
* camera framing
* SVG loading
* SVG overlay
* basic SVG positioning/scaling

No cutting needs to work yet.

### Milestone 2: simplest possible cut

Use a simple generated box as the test STL.

Use one straight open SVG line crossing the box.

Implement a zero-clearance vertical cut.

Expected result:

**one box → two independent watertight pieces**

This is the most important proof of concept.

### Milestone 3: cutting arrangements

Test:

* two intersecting straight paths
* several parallel paths
* path terminating inside model
* closed path

Verify resulting connected components.

### Milestone 4: curves

Implement adaptive SVG curve flattening.

Test:

* circle
* ellipse
* cubic Bézier
* SVG arc

Verify the generated STL approximates the SVG within the requested physical tolerance.

### Milestone 5: clearance

Implement buffered paths and subtraction.

Test:

* straight open path
* curved path
* corners
* intersecting paths
* closed paths

Verify that a requested 0.2 mm clearance actually produces approximately a 0.2 mm physical gap.

### Milestone 6: HueForge

Only after the simple geometry cases are reliable, begin testing real HueForge STLs.

Pay particular attention to:

* very shallow geometry
* dense triangles
* tiny Z differences
* complex path arrangements
* numerical artifacts
* unexpectedly non-manifold results

## First task

Before committing to the geometry implementation, investigate the available browser-compatible mesh libraries and determine the most reliable way to perform these operations.

In particular, investigate whether **Manifold** can cleanly support both:

1. partitioning a mesh along an infinitely thin vertical surface, and
2. subtracting an extruded path ribbon for nonzero clearance.

Do not assume a traditional boolean subtraction API automatically solves the zero-clearance case.

If Manifold cannot perform true surface partitioning robustly, determine what alternative approach is appropriate before implementing a workaround.

Briefly document the geometry strategy and its tradeoffs.

Then implement the smallest proof of concept:

> **A box + one SVG line → two watertight STL meshes.**

Do not build substantial secondary UI functionality until this core operation has been demonstrated successfully.

## Guiding principle

The central abstraction throughout ZKnife should remain:

**An SVG path is a knife.**

At zero clearance it is an infinitely thin knife that partitions the STL.

At nonzero clearance it becomes a knife with physical thickness and removes that amount of material.

Everything else in the application should be built around that model.
