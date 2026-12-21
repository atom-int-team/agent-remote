// This explicit preparation step is the only fixture step that needs npm downloads.
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

const root = new URL('./', import.meta.url);
const output = new URL('generated/', root);
await mkdir(output, { recursive: true });
const read = (path) => readFile(new URL(`node_modules/${path}`, root), 'utf8');
const expected = { 'plotly.js-dist-min': '2.35.2', chemiscope: '1.1.0', jquery: '3.7.1' };
for (const [name, version] of Object.entries(expected)) {
  const actual = JSON.parse(await read(`${name}/package.json`)).version;
  if (actual !== version) throw new Error(`${name}: expected ${version}, found ${actual}; run npm ci`);
}
const [plotly, chemiscope, jquery, plotlyLicense, chemiscopeLicense, bundledLicenses, jqueryLicense] = await Promise.all([
  read('plotly.js-dist-min/plotly.min.js'), read('chemiscope/dist/chemiscope.min.js'),
  read('jquery/dist/jquery.min.js'), read('plotly.js-dist-min/LICENSE'), read('chemiscope/LICENSE'),
  read('chemiscope/dist/chemiscope.min.js.LICENSE.txt'), read('jquery/LICENSE.txt'),
]);
const inline = (source) => source.replace(/<\/script/gi, '<\\/script');
const notices = `Plotly.js ${expected['plotly.js-dist-min']}\n${plotlyLicense}\nChemiscope ${expected.chemiscope}\n${chemiscopeLicense}\nChemiscope bundled dependency notices\n${bundledLicenses}\njQuery ${expected.jquery}\n${jqueryLicense}`;
const shell = (title, body, libraries, startup) => `<!doctype html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${title}</title><style>
html,body{margin:0;width:100%;height:100%;font-family:system-ui,sans-serif;background:white;color:#17202a}
*{box-sizing:border-box} h1{margin:0;padding:8px 12px;font-size:18px;height:40px}
#plot{width:100%;height:calc(100vh - 40px)}
#panels{display:grid;grid-template-columns:minmax(0,1fr) minmax(0,1fr);height:calc(100vh - 44px);gap:4px;padding:4px}
#map,#structure{min-width:0;height:100%;position:relative} #meta,#info{display:none}
</style></head><body>${body}
<script type="text/plain" id="third-party-notices">${inline(notices)}</script>
${libraries.map((source) => `<script>${inline(source)}</script>`).join('\n')}
<script>${inline(startup)}</script></body></html>\n`;
const plotHtml = shell('Plotly offline compatibility fixture', '<h1>Plotly: energy profiles</h1><div id="plot"></div>', [plotly], `
window.fixtureErrors=[];
window.addEventListener('error',e=>fixtureErrors.push(e.message));
window.addEventListener('unhandledrejection',e=>fixtureErrors.push(String(e.reason)));
Plotly.newPlot('plot',[
 {x:[0,1,2,3,4],y:[0,1,4,2,0],name:'Path A',mode:'lines+markers',marker:{size:16}},
 {x:[0,1,2,3,4],y:[1,2,3,1,2],name:'Path B',mode:'lines+markers',marker:{size:12}}
],{margin:{l:50,r:20,t:30,b:45},xaxis:{title:'Reaction coordinate'},yaxis:{title:'Energy (eV)'},legend:{orientation:'h',y:1.12}},
 {responsive:true,displaylogo:false,scrollZoom:true}).then(()=>{window.fixtureReady=true});
`);
const dataset = {
  meta: { name: 'Offline molecules', description: 'Three inline structures for sandbox compatibility checks' },
  structures: [
    { size: 3, names: ['O','H','H'], x: [0,0.95,-0.24], y: [0,0,0.92], z: [0,0,0] },
    { size: 5, names: ['C','H','H','H','H'], x: [0,0.63,-0.63,-0.63,0.63], y: [0,0.63,-0.63,0.63,-0.63], z: [0,0.63,0.63,-0.63,-0.63] },
    { size: 3, names: ['C','O','O'], x: [0,-1.16,1.16], y: [0,0,0], z: [0,0,0] },
  ],
  properties: {
    coordinate: { target: 'structure', values: [0,1,2] },
    energy: { target: 'structure', values: [1,3,2], units: 'eV' },
    molecule: { target: 'structure', values: ['water','methane','carbon dioxide'] },
  },
  settings: { map: { x: { property: 'coordinate' }, y: { property: 'energy' } }, structure: [{bonds:true}], pinned:[0] },
};
const chemHtml = shell('Chemiscope offline compatibility fixture', '<h1>Chemiscope: molecules</h1><div id="meta"></div><div id="info"></div><div id="panels"><div id="map"></div><div id="structure"></div></div>', [jquery, chemiscope], `
window.fixtureErrors=[];
window.addEventListener('error',e=>fixtureErrors.push(e.message));
window.addEventListener('unhandledrejection',e=>fixtureErrors.push(String(e.reason)));
window.fixtureWarnings=[];
const warnings=new Chemiscope.Warnings();
warnings.addHandler(message=>fixtureWarnings.push(message));
Chemiscope.DefaultVisualizer.load({map:'map',meta:'meta',info:'info',structure:'structure'},${JSON.stringify(dataset)},warnings)
 .then(viewer=>{window.fixtureViewer=viewer;window.fixtureReady=true})
 .catch(error=>{fixtureErrors.push(String(error));document.body.dataset.fixtureError=String(error)});
`);
const files = { 'plotly.html': plotHtml, 'chemiscope.html': chemHtml, 'LICENSES.txt': notices };
const hashes = {};
for (const [name, content] of Object.entries(files)) {
  await writeFile(new URL(name, output), content);
  hashes[name] = createHash('sha256').update(content).digest('hex');
}
await writeFile(new URL('manifest.json', output), JSON.stringify({ versions: expected, sha256: hashes }, null, 2) + '\n');
console.log('Prepared self-contained Plotly 2.35.2 and Chemiscope 1.1.0 fixtures (no runtime network).');
