// Serveur des rooms (Cloudflare Pages Functions + base D1 liée sous le nom « DB »).
// Le serveur tient l'horloge de la partie. Les téléphones demandent l'état environ une fois par seconde,
// et c'est cette demande qui fait avancer la partie quand une question est finie.
const LETTRES = "BCDFGHJKMNPQRSTVWXZ";   // sans voyelles ni lettres ambiguës
const DUREE = 10, POINTS_MAX = 1000, POINTS_MIN = 100;   // mêmes valeurs que dans index.html
const MARGE = 3000, PAUSE = 4000, DEPART = 4000, ENTRE = 1000;   // ms
const PRESENT = 12000, OUBLI = 180000, VIE = 12*3600e3;          // ms
const MAX_JOUEURS = 10, MAX_ARTISTES = 3, MAX_QUESTIONS = 10;

const TABLES = [
  "CREATE TABLE IF NOT EXISTS rooms (code TEXT PRIMARY KEY, cree INTEGER, etat TEXT, manche INTEGER, q INTEGER, nb INTEGER, debut INTEGER, revele INTEGER, questions TEXT)",
  "CREATE TABLE IF NOT EXISTS joueurs (code TEXT, n INTEGER, id TEXT, nom TEXT, artistes TEXT, vu INTEGER, PRIMARY KEY (code, n))",
  "CREATE TABLE IF NOT EXISTS reponses (code TEXT, manche INTEGER, q INTEGER, n INTEGER, choix INTEGER, points INTEGER, PRIMARY KEY (code, manche, q, n))",
];

class Refus extends Error { constructor(erreur, statut=400){ super(erreur); this.statut=statut; } }
const json = (corps, status=200) => new Response(JSON.stringify(corps), {status, headers:{"content-type":"application/json","cache-control":"no-store"}});
const entier = (x,min,max) => Number.isSafeInteger(x) && x>=min && x<=max;
const texte = (x,max) => typeof x==="string" ? x.replace(/\s+/g," ").trim().slice(0,max) : "";
const lienDeezer = x => typeof x==="string" && x.length<700 && /^https:\/\/[a-z0-9.-]+\.dzcdn\.net\//.test(x);

export async function onRequestPost({request, env}){
  try{
    if(!env.DB) throw new Refus("indisponible",503);
    if(+request.headers.get("content-length")>100000) throw new Refus("trop long",413);
    const d=await request.json().catch(()=>null);
    if(!d || !Object.hasOwn(ACTIONS,d.action)) throw new Refus("demande illisible");
    return json(await ACTIONS[d.action](env.DB,d,Date.now()));
  }catch(e){
    if(e instanceof Refus) return json({erreur:e.message},e.statut);
    console.error(e); return json({erreur:"panne"},500);
  }
}

async function lireRoom(db,code){
  if(typeof code!=="string" || !/^[A-Z]{4}$/.test(code)) throw new Refus("introuvable",404);
  const room=await db.prepare("SELECT code,cree,etat,manche,q,nb,debut,revele FROM rooms WHERE code=?").bind(code).first()
    .catch(e=>{ if(/no such table/i.test(e.message)) return null; throw e; });
  if(!room) throw new Refus("introuvable",404);
  return room;
}

// La room, ses joueurs et celui qui parle. L'hôte est le premier joueur présent : s'il part, le suivant prend le relais.
async function contexte(db,d,t){
  const room=await lireRoom(db,d.code);
  const {results:joueurs}=await db.prepare("SELECT n,id,nom,artistes,vu FROM joueurs WHERE code=? ORDER BY n").bind(room.code).all();
  const moi=joueurs.find(j=>j.id===d.joueur);
  if(!moi) throw new Refus("joueur inconnu",403);
  if(t-moi.vu>4000){ moi.vu=t; await db.prepare("UPDATE joueurs SET vu=? WHERE code=? AND n=?").bind(t,room.code,moi.n).run(); }
  const presents=joueurs.filter(j=>t-j.vu<PRESENT);
  return {room, joueurs, moi, presents, hote:presents[0]};
}
const reserveHote = c => { if(c.hote.n!==c.moi.n) throw new Refus("reserve a l'hote",403); };

async function inscrire(db,code,nom,t){
  const id=crypto.randomUUID();
  for(let essai=0;essai<4;essai++){
    try{
      await db.prepare("INSERT INTO joueurs (code,n,id,nom,artistes,vu) SELECT ?1,COALESCE(MAX(n),0)+1,?2,?3,'[]',?4 FROM joueurs WHERE code=?1").bind(code,id,nom,t).run();
      return {code, joueur:id};
    }catch(e){ if(essai===3) throw e; }   // deux arrivées au même instant
  }
}

const ACTIONS = {
  async creer(db,d,t){
    const nom=texte(d.nom,16); if(!nom) throw new Refus("nom manquant");
    await db.batch(TABLES.map(s=>db.prepare(s)));
    const vieux=t-VIE;
    await db.batch([
      db.prepare("DELETE FROM reponses WHERE code IN (SELECT code FROM rooms WHERE cree<?)").bind(vieux),
      db.prepare("DELETE FROM joueurs WHERE code IN (SELECT code FROM rooms WHERE cree<?)").bind(vieux),
      db.prepare("DELETE FROM rooms WHERE cree<?").bind(vieux),
    ]);
    for(let essai=0;essai<6;essai++){
      const code=Array.from(crypto.getRandomValues(new Uint32Array(4)),x=>LETTRES[x%LETTRES.length]).join("");
      const {meta}=await db.prepare("INSERT OR IGNORE INTO rooms (code,cree,etat,manche,q,nb,debut,revele) VALUES (?,?,'salon',0,0,0,0,0)").bind(code,t).run();
      if(meta.changes) return inscrire(db,code,nom,t);
    }
    throw new Refus("panne",500);
  },

  async rejoindre(db,d,t){
    const nom=texte(d.nom,16); if(!nom) throw new Refus("nom manquant");
    const room=await lireRoom(db,d.code);
    const {results:joueurs}=await db.prepare("SELECT n,id,nom,vu FROM joueurs WHERE code=?").bind(room.code).all();
    const meme=joueurs.find(j=>j.nom.toLowerCase()===nom.toLowerCase());
    if(meme){   // un joueur déconnecté retrouve sa place et ses points
      if(t-meme.vu<PRESENT) throw new Refus("nom pris",409);
      await db.prepare("UPDATE joueurs SET vu=? WHERE code=? AND n=?").bind(t,room.code,meme.n).run();
      return {code:room.code, joueur:meme.id};
    }
    if(joueurs.filter(j=>t-j.vu<OUBLI).length>=MAX_JOUEURS) throw new Refus("complet",409);
    return inscrire(db,room.code,nom,t);
  },

  async artistes(db,d,t){
    const c=await contexte(db,d,t);
    if(!Array.isArray(d.liste) || d.liste.length>MAX_ARTISTES) throw new Refus("liste illisible");
    const liste=d.liste.map(a=>{
      if(!Array.isArray(a) || !entier(a[0],1,1e12) || !texte(a[1],80)) throw new Refus("liste illisible");
      return [a[0],texte(a[1],80),/^[0-9a-f]{32}$/.test(a[2])?a[2]:null];
    });
    await db.prepare("UPDATE joueurs SET artistes=? WHERE code=? AND n=?").bind(JSON.stringify(liste),c.room.code,c.moi.n).run();
    return ACTIONS.etat(db,d,t);
  },

  async lancer(db,d,t){
    const c=await contexte(db,d,t); reserveHote(c);
    const ok=Array.isArray(d.questions) && d.questions.length>0 && d.questions.length<=MAX_QUESTIONS && d.questions.every(q=>
      entier(q?.bonne,0,3) && lienDeezer(q.son) && Array.isArray(q.options) && q.options.length===4 && q.options.every(o=>entier(o?.id,1,1e12) && texte(o.nom,200) && lienDeezer(o.image)));
    if(!ok) throw new Refus("questions illisibles");
    const questions=d.questions.map(q=>({bonne:q.bonne, son:q.son, options:q.options.map(o=>({id:o.id,nom:texte(o.nom,200),artiste:texte(o.artiste,80),image:o.image}))}));
    await db.batch([
      db.prepare("UPDATE rooms SET etat='jeu',manche=manche+1,q=0,nb=?,debut=?,revele=0,questions=? WHERE code=? AND etat='salon'").bind(questions.length,t+DEPART,JSON.stringify(questions),c.room.code),
      db.prepare("DELETE FROM reponses WHERE code=? AND manche<?").bind(c.room.code,c.room.manche+1),
    ]);
    return ACTIONS.etat(db,d,t);
  },

  async repondre(db,d,t){
    const c=await contexte(db,d,t), r=c.room;
    const ouverte=r.etat==="jeu" && r.manche===d.manche && r.q===d.q && !r.revele && t>=r.debut-500;
    if(ouverte && entier(d.choix,0,3) && Number.isFinite(d.temps)){
      const {bonne}=await db.prepare("SELECT json_extract(questions,'$['||q||'].bonne') AS bonne FROM rooms WHERE code=?").bind(r.code).first();
      const temps=Math.min(DUREE,Math.max(0,d.temps)), juste=bonne===d.choix && temps<DUREE;
      const points=juste?Math.round(POINTS_MIN+(POINTS_MAX-POINTS_MIN)*(1-temps/DUREE)):0;
      await db.prepare("INSERT OR IGNORE INTO reponses (code,manche,q,n,choix,points) VALUES (?,?,?,?,?,?)").bind(r.code,r.manche,r.q,c.moi.n,d.choix,points).run();
    }
    return ACTIONS.etat(db,d,t);
  },

  async salon(db,d,t){   // l'hôte ramène tout le monde au salon pour une nouvelle partie
    const c=await contexte(db,d,t); reserveHote(c);
    await db.prepare("UPDATE rooms SET etat='salon' WHERE code=? AND etat='fin'").bind(c.room.code).run();
    return ACTIONS.etat(db,d,t);
  },

  async quitter(db,d,t){
    const c=await contexte(db,d,t);
    await db.prepare("DELETE FROM joueurs WHERE code=? AND n=?").bind(c.room.code,c.moi.n).run();
    return {};
  },

  async etat(db,d,t){
    const c=await contexte(db,d,t), r=c.room;
    const {results:reponses}=r.etat==="salon"?{results:[]}:await db.prepare("SELECT q,n,choix,points FROM reponses WHERE code=? AND manche=?").bind(r.code,r.manche).all();
    if(r.etat==="jeu") await avancer(db,c,reponses,t);
    const compte=x=>x.q<r.q || r.etat==="fin" || r.revele>0;   // les points de la question en cours restent cachés
    const rep={maintenant:t, code:r.code, etat:r.etat, manche:r.manche, q:r.q, nb:r.nb, debut:r.debut, revele:r.revele,
      joueurs:c.joueurs.filter(j=>r.etat!=="salon"||t-j.vu<OUBLI).map(j=>{
        const les=reponses.filter(x=>x.n===j.n), ici=les.find(x=>x.q===r.q);
        return {n:j.n, nom:j.nom, artistes:JSON.parse(j.artistes), present:t-j.vu<PRESENT, hote:j.n===c.hote.n, moi:j.n===c.moi.n,
          score:les.filter(compte).reduce((a,x)=>a+x.points,0), repondu:!!ici, gain:ici&&compte(ici)?ici.points:null,
          ...(j.n===c.moi.n?{mes:les.filter(compte).map(x=>[x.q,x.points]), choix:ici?.choix??null}:{})};
      })};
    if(r.etat!=="salon" && d.manche!==r.manche) rep.questions=JSON.parse((await db.prepare("SELECT questions FROM rooms WHERE code=?").bind(r.code).first()).questions);
    return rep;
  },
};

// Chaque changement vérifie l'état de départ : si deux téléphones le demandent en même temps, un seul passe.
async function avancer(db,{room:r,presents},reponses,t){
  const essayer=async(sql,...v)=>(await db.prepare(sql).bind(...v,r.code,r.manche,r.q,r.revele).run()).meta.changes;
  const ou=" WHERE code=? AND manche=? AND q=? AND revele=? AND etat='jeu'";
  if(!r.revele){
    const tous=presents.every(j=>reponses.some(x=>x.n===j.n&&x.q===r.q));
    if(t>r.debut+DUREE*1000+MARGE || (t>=r.debut&&tous)){
      if(await essayer("UPDATE rooms SET revele=?"+ou,t)) r.revele=t;
    }
  }else if(t>r.revele+PAUSE){
    if(r.q+1<r.nb){ if(await essayer("UPDATE rooms SET q=q+1,debut=?,revele=0"+ou,t+ENTRE)){ r.q++; r.debut=t+ENTRE; r.revele=0; } }
    else if(await essayer("UPDATE rooms SET etat='fin'"+ou)) r.etat="fin";
  }
}
