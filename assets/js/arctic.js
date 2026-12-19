const menu = document.querySelector('.dock [aria-controls]')
function expand(open) {
  menu.setAttribute('aria-expanded',open)
}
menu.onclick = () => expand(menu.getAttribute('aria-expanded') !== 'true')
document.addEventListener('keydown', e => {
  if(e.key === 'Escape' && menu.getAttribute('aria-expanded')==='true'){
    expand(false)
    menu.focus()
  }
})
document.addEventListener('click',e=>{if(!menu.contains(e.target)) expand(false)})
document.querySelector('.dock').addEventListener('focusout', event => {
  if (event.relatedTarget && !event.currentTarget.contains(event.relatedTarget)) expand(false)
})
window.addEventListener('pageshow', () => expand(false))
matchMedia('(max-width:1100px)').addEventListener('change', () => expand(false))
const plan = document.querySelector('#ea-plan')
const requested = new URLSearchParams(location.search).get('plan')
if(plan && [...plan.options].some(o=>o.value===requested)) plan.value=requested
document.querySelectorAll('.gallery').forEach(group=>{
  const frames = group.querySelectorAll('figure')
  const buttons = group.querySelectorAll('.tools button')
  function show(index){
    frames.forEach((frame,i)=>{
      frame.hidden=i!==index
      if(frame.hidden) frame.querySelector('video')?.pause()
      buttons[i].setAttribute('aria-pressed',i===index)
    })
  }
  buttons.forEach((b,i)=>b.onclick=()=>show(i))
  show(0)
})
const scene=document.querySelector('.scene')
if(scene && matchMedia('(pointer:fine) and (prefers-reduced-motion:no-preference)').matches){
  document.addEventListener('pointermove',e=>{
    scene.style.setProperty('--x',(e.clientX/innerWidth-.5)*14+'px')
    scene.style.setProperty('--y',(e.clientY/innerHeight-.5)*12+'px')
  })
}

const theme = document.querySelector('.theme')
function syncTheme() {
  const dark = document.documentElement.dataset.theme === 'dark'
  theme.setAttribute('aria-pressed', String(dark))
  theme.title = dark ? 'Switch to light mode' : 'Switch to dark mode'
}
syncTheme()
theme.addEventListener('click', () => {
  const next = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'
  document.documentElement.dataset.theme = next
  syncTheme()
  try { localStorage.setItem('zp-theme', next) } catch {}
})
window.addEventListener('pageshow', () => {
  try { document.documentElement.dataset.theme = localStorage.getItem('zp-theme') || 'dark' } catch {}
  syncTheme()
})

// Keep the image fallback and small brand marks static. Only animate the
// calibrated face beneath the fixed needle on the home page.
async function animateDial() {
  const image = scene.querySelector('img')
  const control = document.querySelector('.motion')
  const reduced = matchMedia('(prefers-reduced-motion: reduce)')
  const response = await fetch(image.src)
  if (!response.ok) return
  const svg = new DOMParser().parseFromString(await response.text(), 'image/svg+xml').documentElement
  const face = svg.querySelector('#motion')
  if (!face || !face.animate) return
  svg.setAttribute('aria-hidden','true')
  image.replaceWith(svg)
  face.style.transformOrigin = '300px 300px'
  const turn = face.animate([{transform:'rotate(0deg)'},{transform:'rotate(360deg)'}],
    {duration:90000, iterations:Infinity})
  let paused = false
  function updateMotion() {
    control.hidden = reduced.matches
    if (paused || reduced.matches || document.hidden) turn.pause()
    else turn.play()
    control.classList.toggle('paused', paused)
    control.title = paused ? 'Resume compass rotation' : 'Pause compass rotation'
    control.setAttribute('aria-label', control.title)
  }
  control.addEventListener('click', () => {
    paused = !paused
    updateMotion()
  })
  reduced.addEventListener('change', updateMotion)
  document.addEventListener('visibilitychange', updateMotion)
  updateMotion()
}
if (scene) animateDial().catch(() => { /* Static image remains available offline. */ })
