# Ghid de utilizare: anonimizarea documentelor

Modulul este experimental și este dezactivat implicit. Un administrator îl poate
activa numai după validarea infrastructurii, a permisiunilor și a mediului de
execuție. Detectarea automată poate omite informații: verificați fiecare rezultat
înainte de distribuire. Acest instrument nu stabilește conformitatea GDPR.

## Încărcare și configurare

1. Selectați **Anonimizare documente** și alegeți un profil: date cu caracter
   personal, publicare, pregătire pentru analiză AI, audit financiar sau profil
   personalizat.
2. Selectați categoriile necesare. Interfața indică dacă se utilizează Azure
   Language sau reguli locale. Identificatorii suplimentari sunt căutați literal,
   nu ca expresii regulate.
3. Alegeți **PDF redactat**, **Markdown anonimizat** sau ambele. Raportul este
   opțional și nu poate fi singurul format selectat. Verificarea manuală este
   activată implicit.
4. Încărcați fișiere PDF, JPG, PNG sau TIFF și porniți anonimizarea. Limita
   implicită este de 10 pagini pe document. Fișierele prea mari sau invalide pot
   fi respinse.

Chiar dacă dezactivați verificarea manuală, detecțiile incerte și problemele OCR
trimit documentul la verificare. Semnăturile și fotografiile nu sunt detectate
automat și trebuie marcate manual.

## Verificare și redactare

1. Deschideți **Verifică** pentru un document care necesită atenție.
2. Navigați între pagini și folosiți zoomul, filtrele și lista detecțiilor.
   Alegeți **Aprobă** sau **Respinge** pentru fiecare propunere și verificați
   avertizările de calitate OCR.
3. Pentru informații nedetectate, selectați **Desenează o zonă manuală** și
   trasați dreptunghiul pe pagină; coordonatele pot fi introduse și procentual.
   O zonă selectată poate fi extinsă. Detecțiile automate nu pot fi micșorate
   astfel încât să nu mai acopere regiunea identificată.
4. Rezolvați toate detecțiile, apoi selectați **Finalizează verificarea și
   validează exportul**. Dacă verificarea automată ulterioară găsește date
   reziduale, documentul revine la verificare.

Verificați separat indicatorii de **verificare umană** și **validare tehnică**.
Niciunul nu garantează că au fost identificate toate informațiile sensibile.
PDF-ul obținut este o copie derivată; semnăturile digitale ale originalului nu
mai sunt valabile.

## Descărcare și curățare

După finalizare, descărcați formatele generate individual sau selectați
documentele și folosiți **Descarcă selecția ca ZIP**. Arhiva de anonimizare
conține doar rezultatele permise, nu originalele sau extracția brută. Dacă o
regiune vizuală nu poate fi asociată în mod sigur cu textul, exportul Markdown
este blocat și documentul trebuie verificat.

**Redactarea** înlocuiește textul selectat cu marcatori generici.
**Pseudonimizarea** utilizează marcatori consecvenți în lot, dar nu este
echivalentă cu anonimizarea ireversibilă. Nu este exportată automat o mapare
inversă. Alegeți politica de divulgare adecvată și verificați inclusiv informația
contextuală care poate permite reidentificarea.

Puteți anula un lot activ și apoi folosi **Curăță sesiunea** când procesarea s-a
oprit și autorizația temporară de încărcare a expirat. O cerere OCR deja trimisă
poate continua în Azure. Ștergerea logică nu implică neapărat eliminarea imediată
a copiilor păstrate de politici de retenție, soft delete sau backup.
