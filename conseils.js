/* ============================================================================
   conseils.js  —  Taher Yahia
   Charte : « recommandations vestimentaires », « alertes quand les conditions
   changent », « aider à planifier les activités de plein air ».
   ----------------------------------------------------------------------------
   Règle d'équipe : un fichier, un responsable.
   -> Je ne touche PAS à api.js (Ahmed). Je consomme getDetails().
   -> Je ne touche PAS à index.html (Ilyes). J'utilise ses ids.
   -> Les 3 fonctions métier sont PURES : une entrée, une sortie, aucun DOM.
      C'est ce qu'Abdelraouf teste sans navigateur.
   ----------------------------------------------------------------------------
   Contrat exposé (window.MeteoConseils) :
     recommandations(donnees) -> tableau de textes (tenue)
     alertes(donnees)         -> texte  ou  null
     activite(donnees)        -> texte
     chargerConseils(ville)   -> remplit la page (fonction d'affichage)
   Entrée attendue, fournie par api.js :
     { ressenti, humidite, ventKmh, pluieProba, uv }
     chaque valeur = number, ou null si l'API ne la donne pas.
   ========================================================================== */

(function () {
  'use strict';

  /* --- Seuils : regroupés ici pour être modifiables en un seul endroit ---- */
  var FROID        = 5;    /* °C ressentis : en dessous, manteau chaud        */
  var FRAIS        = 14;   /* °C ressentis : en dessous, veste                */
  var DOUX         = 24;   /* °C ressentis : en dessous, manches longues      */
  var PLUIE_TENUE  = 50;   /* % : à partir de là, parapluie                   */
  var PLUIE_ALERTE = 70;   /* % : à partir de là, bandeau d'alerte            */
  var VENT_TENUE   = 40;   /* km/h : à partir de là, coupe-vent               */
  var VENT_ALERTE  = 60;   /* km/h : à partir de là, bandeau d'alerte         */
  var CHALEUR_ALERTE = 38; /* °C ressentis : à partir de là, bandeau d'alerte */
  var UV_ELEVE     = 6;    /* indice UV : à partir de là, protection solaire  */

  /* --- Références DOM : contrat avec index.html (fichier d'Ilyes) --------- */
  var elSection   = document.getElementById('conseils-section');
  var elTenue     = document.getElementById('conseils-tenue');
  var elActivite  = document.getElementById('conseils-activite');
  var elAlerte    = document.getElementById('alerte-bandeau');
  var elAlerteTxt = document.getElementById('alerte-texte');

  /* --- Utilitaires ------------------------------------------------------- */

  /**
   * Une valeur est exploitable seulement si c'est un nombre fini.
   * Une valeur absente (null, undefined, NaN, "12") est ignorée :
   * c'est ce qui évite d'afficher « NaN °C » à l'écran.
   */
  function estNombre(valeur) {
    return typeof valeur === 'number' && isFinite(valeur);
  }

  /* Accès sûr à un champ : renvoie null si l'objet ou le champ manque */
  function lire(donnees, champ) {
    if (!donnees || !estNombre(donnees[champ])) { return null; }
    return donnees[champ];
  }

  /* --- 1. Recommandations vestimentaires --------------------------------- */

  /**
   * Transforme les conditions en conseils de tenue.
   * Chaque critère absent est simplement ignoré.
   * @returns {string[]} 1 à 3 conseils, jamais vide
   */
  function recommandations(donnees) {
    var conseils = [];
    var ressenti = lire(donnees, 'ressenti');
    var pluie    = lire(donnees, 'pluieProba');
    var vent     = lire(donnees, 'ventKmh');
    var uv       = lire(donnees, 'uv');

    /* Température ressentie : le critère principal */
    if (ressenti !== null) {
      if (ressenti < FROID) {
        conseils.push('Manteau chaud, bonnet et gants : il fait ' + Math.round(ressenti) + ' °C ressentis.');
      } else if (ressenti < FRAIS) {
        conseils.push('Une bonne veste suffira : ' + Math.round(ressenti) + ' °C ressentis.');
      } else if (ressenti < DOUX) {
        conseils.push('Manches longues conseillées : ' + Math.round(ressenti) + ' °C ressentis.');
      } else {
        conseils.push('Tenue légère : ' + Math.round(ressenti) + ' °C ressentis.');
      }
    }

    /* Pluie */
    if (pluie !== null && pluie >= PLUIE_TENUE) {
      conseils.push('Prenez un parapluie : ' + Math.round(pluie) + ' % de risque de pluie.');
    }

    /* Vent */
    if (vent !== null && vent >= VENT_TENUE) {
      conseils.push('Un coupe-vent sera utile : rafales à ' + Math.round(vent) + ' km/h.');
    }

    /* Soleil */
    if (uv !== null && uv >= UV_ELEVE) {
      conseils.push('Protection solaire recommandée : indice UV ' + Math.round(uv) + '.');
    }

    /* Aucune donnée exploitable : on le dit, on n'affiche pas du vide */
    if (conseils.length === 0) {
      conseils.push('Pas de recommandation particulière aujourd\u2019hui.');
    }

    return conseils;
  }

  /* --- 2. Alertes -------------------------------------------------------- */

  /**
   * Alerte à afficher en bandeau quand les conditions deviennent risquées.
   * @returns {string|null} le texte de l'alerte, ou null s'il n'y a rien à dire
   */
  function alertes(donnees) {
    var pluie    = lire(donnees, 'pluieProba');
    var vent     = lire(donnees, 'ventKmh');
    var ressenti = lire(donnees, 'ressenti');
    var motifs   = [];

    if (pluie !== null && pluie >= PLUIE_ALERTE) {
      motifs.push('pluie forte (' + Math.round(pluie) + ' %)');
    }
    if (vent !== null && vent >= VENT_ALERTE) {
      motifs.push('vent fort (' + Math.round(vent) + ' km/h)');
    }
    if (ressenti !== null && ressenti >= CHALEUR_ALERTE) {
      motifs.push('chaleur extrême (' + Math.round(ressenti) + ' °C ressentis)');
    }

    if (motifs.length === 0) { return null; }

    return 'Attention aujourd\u2019hui : ' + motifs.join(' et ') + '.';
  }

  /* --- 3. Activité de plein air ------------------------------------------ */

  /**
   * Suggestion d'activité extérieure selon les conditions.
   * @returns {string} toujours une phrase
   */
  function activite(donnees) {
    var pluie    = lire(donnees, 'pluieProba');
    var vent     = lire(donnees, 'ventKmh');
    var ressenti = lire(donnees, 'ressenti');

    /* Le pire critère décide, dans l'ordre : pluie, vent, froid, chaleur */
    if (pluie !== null && pluie >= PLUIE_ALERTE) {
      return 'Journée à privilégier en intérieur : forte probabilité de pluie.';
    }
    if (vent !== null && vent >= VENT_ALERTE) {
      return 'Évitez le vélo et les activités exposées : vent fort.';
    }
    if (ressenti !== null && ressenti >= CHALEUR_ALERTE) {
      return 'Activité physique tôt le matin ou en fin de journée : il fait très chaud.';
    }
    if (ressenti !== null && ressenti < FROID) {
      return 'Une marche courte est possible, couvrez-vous bien.';
    }
    if (pluie !== null && pluie < PLUIE_TENUE && vent !== null && vent < VENT_TENUE) {
      return 'Bonnes conditions : marche, vélo ou footing possibles.';
    }
    return 'Conditions correctes pour une activité en extérieur.';
  }

  /* --- 4. Affichage (seule partie qui touche au DOM) --------------------- */

  function afficherAlerte(texte) {
    if (!elAlerte || !elAlerteTxt) { return; }
    if (texte) {
      elAlerteTxt.textContent = texte;
      elAlerte.hidden = false;
    } else {
      elAlerteTxt.textContent = '';
      elAlerte.hidden = true;
    }
  }

  function afficherListe(element, conseils) {
    if (!element) { return; }
    /* On vide la liste avant de la remplir : sinon les conseils s'empilent */
    while (element.firstChild) { element.removeChild(element.firstChild); }
    conseils.forEach(function (texte) {
      var item = document.createElement('li');
      item.textContent = texte;
      element.appendChild(item);
    });
  }

  function afficherConseils(donnees) {
    afficherAlerte(alertes(donnees));
    afficherListe(elTenue, recommandations(donnees));
    if (elActivite) { elActivite.textContent = activite(donnees); }
    if (elSection) { elSection.hidden = false; }
  }

  function masquerConseils() {
    if (elSection) { elSection.hidden = true; }
    afficherAlerte(null);
  }

  /**
   * Charge les détails puis affiche alertes et conseils.
   * @param {string} ville
   */
  function chargerConseils(ville) {
    /* getDetails() est écrit par Ahmed. Tant qu'il n'existe pas,
       on masque la section au lieu de casser la page. */
    if (!window.MeteoApi || typeof window.MeteoApi.getDetails !== 'function') {
      masquerConseils();
      return;
    }

    window.MeteoApi.getDetails(ville)
      .then(function (donnees) {
        afficherConseils(donnees);
      })
      .catch(function () {
        /* Les conseils sont un plus : en cas d'échec, la météo reste lisible */
        masquerConseils();
      });
  }

  /* --- API publique du fichier ------------------------------------------- */
  window.MeteoConseils = {
    recommandations: recommandations,
    alertes: alertes,
    activite: activite,
    chargerConseils: chargerConseils,
    afficherConseils: afficherConseils
  };

  /* Premier affichage, une fois la page construite */
  document.addEventListener('DOMContentLoaded', function () {
    chargerConseils('Tunis');
  });

})();
