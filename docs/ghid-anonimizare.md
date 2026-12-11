# Ghid de utilizare: anonimizarea documentelor

Modulul este activ în instanța MFIB. Pentru o instalare nouă rămâne opt-in și un
administrator îl activează numai după validarea infrastructurii și a
permisiunilor. Detectarea automată poate omite informații: verificați rezultatul
înainte de distribuire. Acest instrument nu stabilește conformitatea GDPR.

## Încărcare și configurare

1. Selectați **Anonimizare documente**. Azure Language detectează automat limba
   și analizează toate categoriile PII predefinite; nu trebuie să selectați
   manual CNP, nume, telefon, adrese sau alte tipuri cunoscute de serviciu.
2. Dacă este necesar, deschideți **Opțiuni avansate** pentru pragul de atenție
   manuală, verificare manuală completă, identificatori literali suplimentari
   sau formatele PDF/Markdown.
3. Încărcați fișiere PDF, JPG, PNG sau TIFF și porniți anonimizarea. Limita
   implicită este de 10 pagini pe document. Fișierele prea mari sau invalide pot
   fi respinse.

Detecțiile sigure și mapate sunt aprobate automat. Detecțiile incerte și
problemele OCR trimit documentul la verificare. Semnăturile și fotografiile nu
sunt detectate automat și trebuie marcate manual.

## Verificare și redactare

1. Deschideți **Verifică** numai dacă documentul necesită atenție.
2. Previzualizarea arată implicit măștile negre. Folosiți **Arată zonele de
   detectare** pentru corectarea excepțiilor; lista este filtrată implicit la
   acestea. Butonul **Arată toate** afișează și entitățile aprobate automat.
   Alegeți **Aprobă** sau **Respinge** pentru excepții și verificați avertizările
   de calitate OCR.
3. Pentru informații nedetectate, selectați **Desenează o zonă manuală** și
   trasați dreptunghiul pe pagină; coordonatele pot fi introduse și procentual.
   O zonă selectată poate fi extinsă. Detecțiile automate nu pot fi micșorate
   astfel încât să nu mai acopere regiunea identificată.
4. Rezolvați toate detecțiile, apoi selectați **Finalizează verificarea și
   validează exportul**. Dacă verificarea automată ulterioară găsește date
   reziduale mapate sigur, zona este acoperită și verificarea este reluată
   automat de cel mult două ori. Dacă reziduul necesită o decizie, previzualizarea
   arată PDF-ul candidat și numai noile excepții.
5. Dacă sunt afișate numai excepții pe PDF-ul candidat, folosiți **Acceptă
   candidatul și exportă**. Acțiunea aprobă zonele mapate, respinge intrările
   fără coordonate și finalizează candidatul fără o nouă rundă redundantă
   Language PII.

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
oprit și autorizația temporară de încărcare a expirat. Interfața afișează timpul rămas;
SAS-ul de upload este valid 15 minute, urmat de un buffer de siguranță de 2
minute. O cerere OCR deja trimisă poate continua în Azure. Ștergerea logică nu
implică neapărat eliminarea imediată a copiilor păstrate de politici de retenție,
soft delete sau backup.
