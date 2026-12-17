# Deckshare

PPT/PDF를 받는 사람별 링크로 공유하고, 누가 어떤 슬라이드를 얼마나 봤는지 추적해요. 편집 화면에서 원하는 페이지 위에 영상(파일 또는 유튜브 링크)을 올리고, 끌어서 위치와 크기를 맞출 수 있어요.

## 실행

```bash
npm install
```

```bash
ADMIN_PASSWORD=원하는비밀번호 npm start
```

- Node 22.5 이상, PPT/PPTX 변환을 위해 LibreOffice(`soffice`)가 필요해요. PDF만 올린다면 없어도 돼요.
- 데이터(DB, 업로드 파일)는 `data/`에 저장돼요. `DATA_DIR`, `PORT` 환경 변수로 바꿀 수 있어요.
