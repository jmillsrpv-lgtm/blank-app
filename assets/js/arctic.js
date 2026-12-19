const menu = document.querySelector('.dock button')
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
