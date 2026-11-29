import { XMLParser, XMLValidator } from 'fast-xml-parser';
import { GeometryError } from '../geometry/errors.js';
import { parseSvgPathData } from './path-data.js';

const IDENTITY = [1, 0, 0, 1, 0, 0];
const NUMBER = '[+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?';
const SUPPORTED = new Set(['line', 'polyline', 'polygon', 'rect', 'path']);
const DEFINITIONS = new Set(['defs', 'symbol', 'clipPath', 'mask', 'marker', 'pattern', 'linearGradient', 'radialGradient', 'filter']);
const METADATA = new Set(['metadata', 'title', 'desc']);
const fail = (message, code = 'INVALID_SVG', details = {}) => { throw new GeometryError(code, message, details); };
const label = (name, a) => `<${name}${a.id ? ` id="${a.id}"` : ''}>`;
const unsupported = (name, a, feature) => fail(`${label(name, a)}: unsupported ${feature}`, 'UNSUPPORTED_SVG', { element: name, id: a.id ?? null, feature });
const localName = name => name.split(':').at(-1);

function numbers(raw, context) {
  if (typeof raw !== 'string' || !raw.trim()) fail(`${context} requires numbers`);
  const values = [];
  let remainder = raw.trim(), first = true;
  while (remainder) {
    if (!first) {
      const separator = remainder.match(/^(?:\s+,?\s*|,\s*)/);
      if (separator) remainder = remainder.slice(separator[0].length);
      else if (!/^[+\-.]/.test(remainder)) fail(`${context}: invalid number separator`);
    }
    const match = remainder.match(new RegExp(`^${NUMBER}`));
    if (!match) fail(`${context}: invalid numeric list`);
    const value = Number(match[0]);
    if (!Number.isFinite(value)) fail(`${context}: non-finite number`);
    values.push(value); remainder = remainder.slice(match[0].length); first = false;
  }
  return values;
}

function multiply(left, right) {
  const [a,b,c,d,e,f] = left, [g,h,i,j,k,l] = right;
  const matrix = [a*g+c*h,b*g+d*h,a*i+c*j,b*i+d*j,a*k+c*l+e,b*k+d*l+f];
  if (!matrix.every(Number.isFinite)) fail('SVG transform overflows finite coordinates');
  return matrix;
}
const apply = (m, [x,y]) => {
  const p = [m[0]*x+m[2]*y+m[4],m[1]*x+m[3]*y+m[5]];
  if (!p.every(Number.isFinite)) fail('SVG primitive overflows finite coordinates');
  return p;
};

function parseTransform(raw) {
  if (raw === undefined || raw.trim() === '') return IDENTITY;
  let remainder = raw.trim(), result = IDENTITY;
  while (remainder) {
    const match = remainder.match(/^([A-Za-z]+)\s*\(([^()]*)\)/);
    if (!match) fail(`Invalid SVG transform: ${raw}`);
    const name = match[1], v = numbers(match[2], `${name} transform`);
    let m;
    if (name === 'matrix' && v.length === 6) m = v;
    else if (name === 'translate' && [1,2].includes(v.length)) m = [1,0,0,1,v[0],v[1] ?? 0];
    else if (name === 'scale' && [1,2].includes(v.length)) m = [v[0],0,0,v[1] ?? v[0],0,0];
    else if (name === 'rotate' && [1,3].includes(v.length)) {
      const angle = v[0]*Math.PI/180, c = Math.cos(angle), s = Math.sin(angle);
      m = [c,s,-s,c,0,0];
      if (v.length === 3) m = multiply(multiply([1,0,0,1,v[1],v[2]],m),[1,0,0,1,-v[1],-v[2]]);
    } else if (name === 'skewX' && v.length === 1) m = [1,0,Math.tan(v[0]*Math.PI/180),1,0,0];
    else if (name === 'skewY' && v.length === 1) m = [1,Math.tan(v[0]*Math.PI/180),0,1,0,0];
    else fail(`Unsupported or malformed SVG transform ${name}`, 'UNSUPPORTED_SVG');
    result = multiply(result,m);
    remainder = remainder.slice(match[0].length).trimStart();
    if (remainder.startsWith(',')) { remainder = remainder.slice(1).trimStart(); if (!remainder) fail('Trailing SVG transform comma'); }
  }
  return result;
}

function documentTree(svgText) {
  if (typeof svgText !== 'string' || !svgText.trim()) fail('SVG document is empty');
  const xmlCharacter = value => value === 9 || value === 10 || value === 13 || value >= 0x20 && value <= 0xd7ff || value >= 0xe000 && value <= 0xfffd || value >= 0x10000 && value <= 0x10ffff;
  for (const character of svgText) if (!xmlCharacter(character.codePointAt(0))) fail('SVG contains an invalid XML character');
  // Never let the XML parser see declared entities, including external DTDs.
  const markup = svgText.replace(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/g, '');
  if (/<!\s*(?:DOCTYPE|ENTITY)\b/i.test(markup)) fail('SVG DTD/entity declarations are forbidden');
  if (/<\?xml-stylesheet\b/i.test(markup)) fail('External SVG stylesheets are unsupported', 'UNSUPPORTED_SVG');
  if (/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(markup)) fail('SVG contains an undeclared or malformed entity');
  for (const reference of markup.matchAll(/&#(x[0-9a-fA-F]+|\d+);/g)) {
    const raw = reference[1], value = raw[0] === 'x' ? Number.parseInt(raw.slice(1),16) : Number(raw);
    if (!xmlCharacter(value)) fail('SVG contains an invalid XML character reference');
  }
  const valid = XMLValidator.validate(svgText, { allowBooleanAttributes: false });
  if (valid !== true) fail(`Malformed SVG XML: ${valid.err.msg}`, 'INVALID_SVG', { line: valid.err.line, column: valid.err.col });
  let tree;
  try {
    tree = new XMLParser({ preserveOrder:true, ignoreAttributes:false, attributeNamePrefix:'', parseTagValue:false, parseAttributeValue:false, processEntities:false, ignoreDeclaration:true, commentPropName:'#comment', cdataPropName:'#cdata' }).parse(svgText);
  } catch (error) { fail(`Malformed SVG XML: ${error.message}`); }
  // Decode XML attribute entities in one pass; never recursively expand an encoded ampersand.
  const predefined = { amp:'&', lt:'<', gt:'>', quot:'"', apos:"'" };
  const decodeAttributes = nodes => {
    for (const node of nodes) {
      for (const [name, value] of Object.entries(node[':@'] ?? {})) {
        node[':@'][name] = value.replace(/&(?:#(x[0-9a-fA-F]+|\d+)|(amp|lt|gt|quot|apos));/g, (_, raw, named) => named ? predefined[named] : String.fromCodePoint(raw[0] === 'x' ? Number.parseInt(raw.slice(1), 16) : Number(raw)));
      }
      for (const [name, children] of Object.entries(node)) if (name !== ':@' && Array.isArray(children)) decodeAttributes(children);
    }
  };
  decodeAttributes(tree);
  const roots = tree.filter(node => Object.keys(node).some(key => !key.startsWith('#') && !key.startsWith('?') && key !== ':@'));
  if (roots.length !== 1) fail('Exactly one SVG root element is required');
  const root = roots[0], rootName = Object.keys(root).find(key => key !== ':@');
  if (localName(rootName) !== 'svg') fail('SVG root element is required');
  // Stylesheets have document-wide effects even when nested in definitions/hidden groups.
  const scan = nodes => {
    for (const node of nodes) for (const [key, children] of Object.entries(node)) {
      if (key === ':@') continue;
      if (localName(key) === 'style') unsupported('style', node[':@'] ?? {}, 'CSS stylesheet');
      if (key.startsWith('?') && /stylesheet/i.test(key)) fail('SVG stylesheets are unsupported', 'UNSUPPORTED_SVG');
      if (Array.isArray(children)) scan(children);
    }
  };
  scan(tree);
  return {root, rootName};
}

function viewBoxOf(root) {
  const v = numbers(root[':@']?.viewBox, 'SVG viewBox');
  if (v.length !== 4 || v[2] <= 0 || v[3] <= 0) fail('SVG viewBox must contain minX minY positive-width positive-height');
  return {minX:v[0],minY:v[1],width:v[2],height:v[3]};
}

export function parseSvgViewBox(svgText) { return viewBoxOf(documentTree(svgText).root); }

export function normalizeSvgModelTransform(transform = {}) {
  const scale = Number(transform.scale ?? 1), offsetX = Number(transform.offsetX ?? 0), offsetY = Number(transform.offsetY ?? 0);
  if (!(Number.isFinite(scale) && scale > 0) || !Number.isFinite(offsetX) || !Number.isFinite(offsetY)) fail('SVG scale must be positive and offsets finite');
  return {scale,offsetX,offsetY};
}

/** Centered viewBox fit, Y inversion, then model-center scale and world XY offsets. */
export function resolveSvgPaths(svgText, {modelBounds, svgTransform, tolerance = 0.05} = {}) {
  if (!(Number.isFinite(tolerance) && tolerance > 0)) fail('SVG tolerance must be positive and finite');
  const {root, rootName} = documentTree(svgText), viewBox = viewBoxOf(root);
  const transform = normalizeSvgModelTransform(svgTransform);
  const minX = modelBounds?.min?.[0] ?? modelBounds?.minX, maxX = modelBounds?.max?.[0] ?? modelBounds?.maxX;
  const minY = modelBounds?.min?.[1] ?? modelBounds?.minY, maxY = modelBounds?.max?.[1] ?? modelBounds?.maxY;
  if (![minX,maxX,minY,maxY].every(Number.isFinite) || !(maxX > minX && maxY > minY)) fail('Finite positive model XY bounds are required');
  const centerX = minX+(maxX-minX)/2, centerY = minY+(maxY-minY)/2;
  const scale = Math.min((maxX-minX)/viewBox.width,(maxY-minY)/viewBox.height)*transform.scale;
  const mapping = [scale,0,0,-scale,centerX-(viewBox.minX+viewBox.width/2)*scale+transform.offsetX,centerY+(viewBox.minY+viewBox.height/2)*scale+transform.offsetY];
  const paths = [];
  let ordinal = 0, segments = 0;
  const visit = (node, parent, inherited, isRoot = false) => {
    const key = Object.keys(node).find(k => k !== ':@');
    if (!key || key.startsWith('#') || key.startsWith('?')) return;
    const name = localName(key), a = node[':@'] ?? {}, children = node[key];
    const namespaces=Object.create(inherited.namespaces ?? null);
    for(const [attribute,value] of Object.entries(a)) {
      if(attribute==='xmlns') namespaces['']=value;
      else if(attribute.startsWith('xmlns:')) namespaces[attribute.slice(6)]=value;
    }
    const prefix=key.includes(':')?key.split(':')[0]:'', namespace=namespaces[prefix];
    if(prefix && namespace===undefined) fail(`${label(name,a)} has an undeclared XML namespace prefix`);
    const foreign=namespace!==undefined && namespace!=='' && namespace!=='http://www.w3.org/2000/svg';
    if(isRoot && foreign) unsupported(name,a,'non-SVG root namespace');
    if (METADATA.has(name) || DEFINITIONS.has(name)) return;
    const style = {}, important = new Set();
    const inline = (a.style ?? '').replace(/\/\*[\s\S]*?\*\//g,'');
    if (inline.includes('/*')) unsupported(name,a,'unterminated inline CSS comment');
    for (const declaration of inline.split(';')) {
      if (!declaration.trim()) continue;
      const colon = declaration.indexOf(':');
      if (colon < 1) fail(`${label(name,a)} has malformed inline style`);
      const property = declaration.slice(0,colon).trim().toLowerCase();
      const value = declaration.slice(colon+1).trim(), priority = /\s*!important\s*$/i.test(value);
      if (important.has(property) && !priority) continue;
      if (priority) important.add(property);
      style[property] = value.replace(/\s*!important\s*$/i,'');
    }
    const display = (style.display ?? a.display)?.toLowerCase();
    const visibilityValue = (style.visibility ?? a.visibility)?.toLowerCase();
    if ([display,visibilityValue].some(value=>value?.includes('('))) unsupported(name,a,'computed CSS visibility/display');
    const visibility = visibilityValue === undefined || visibilityValue === 'inherit' ? inherited.visibility : visibilityValue;
    const displayNone = inherited.displayNone || display === 'none';
    if (displayNone) return;
    const visible = visibility !== 'hidden' && visibility !== 'collapse';
    const pending = [...(inherited.pending ?? [])];
    const defer = feature => pending.push({name,a,feature});
    const state = {displayNone,visibility,pending,namespaces};
    if (name === 'svg' && !isRoot) defer('nested SVG viewport');
    if (!SUPPORTED.has(name) && !['svg','g','a'].includes(name)) defer('visible element');
    if (foreign) defer('non-SVG geometry namespace');
    for (const feature of ['clip-path','mask','filter','marker-start','marker-mid','marker-end']) {
      if ((style[feature] ?? a[feature]) && (style[feature] ?? a[feature]) !== 'none') defer(feature);
    }
    for (const feature of ['transform','transform-origin','transform-box','d','x','y','width','height','rx','ry','offset-path']) if (style[feature] !== undefined) defer(`CSS ${feature}`);
    if (visible && pending.length) { const blocked=pending[0];unsupported(blocked.name,blocked.a,blocked.feature); }
    const matrix = multiply(parent, parseTransform(a.transform));
    if (SUPPORTED.has(name)) {
      ordinal++;
      if (!visible) return;
      const num = (attribute, fallback) => {
        if (a[attribute] === undefined && fallback !== undefined) return fallback;
        const raw = a[attribute];
        if (typeof raw !== 'string' || !new RegExp(`^\\s*${NUMBER}\\s*$`).test(raw)) fail(`${label(name,a)} requires finite numeric ${attribute}`);
        const value = Number(raw); if (!Number.isFinite(value)) fail(`${label(name,a)} has non-finite ${attribute}`); return value;
      };
      let subpaths;
      if (name === 'path') {
        try { subpaths = parseSvgPathData(a.d, {tolerance,transform:matrix}); }
        catch (error) { if (error instanceof GeometryError) { error.message = `${label(name,a)}: ${error.message}`; error.details = {...error.details, element:name,id:a.id ?? null}; } throw error; }
      } else {
        let points, closed = false;
        if (name === 'line') points = [[num('x1',0),num('y1',0)],[num('x2',0),num('y2',0)]];
        else if (name === 'rect') {
          if (a.rx !== undefined || a.ry !== undefined) unsupported(name,a,'rounded rectangle radii');
          const x = num('x',0), y = num('y',0), w = num('width'), h = num('height');
          if (!(w > 0 && h > 0)) fail(`${label(name,a)} requires positive width and height`);
          points = [[x,y],[x+w,y],[x+w,y+h],[x,y+h]]; closed = true;
        } else {
          const v = numbers(a.points, `${label(name,a)} points`);
          if (v.length % 2 || v.length < (name === 'polygon' ? 6 : 4)) fail(`${label(name,a)} has an invalid point list`);
          points = []; for (let i=0;i<v.length;i+=2) points.push([v[i],v[i+1]]);
          closed = name === 'polygon';
        }
        subpaths = [{closed,points:points.map(p => apply(matrix,p))}];
      }
      subpaths.forEach((path,index) => {
        segments += Math.max(0,path.points.length-1)+(path.closed ? 1 : 0);
        if (segments > 100000) fail('SVG exceeds 100000 flattened segments', 'RESOURCE_LIMIT');
        paths.push({id:`${ordinal}:${a.id || name}:${index+1}`,closed:path.closed,points:path.points});
      });
      return;
    }
    if (!['svg','g','a'].includes(name) && visible) unsupported(name,a,'visible element');
    if (Array.isArray(children)) for (const child of children) visit(child,matrix,state);
  };
  visit(root,mapping,{displayNone:false,visibility:'visible'},true);
  if (!paths.length) fail('SVG contains no visible usable centerline primitives');
  return {viewBox,svgTransform:transform,paths};
}
