@echo off
chcp 65001 > nul
cd /d "c:\sb_file\매출장부"
echo ========================================================
echo  리사님의 매출장부 - 오늘 소싱 데이터 자동 최신화 시작!
echo ========================================================
echo.
echo [1/3] 지마켓 31개 카테고리 오늘 최신 1~100위 수집 중...
node update_all_today.js gmarket
echo.
echo [2/3] 다나와 실시간 배송비포함+카드할인 최저가 매칭 중 (저속 안전모드)...
node update_all_today.js danawa all
echo.
echo [3/3] GitHub 자동 반영 중...
git add gmarket_best100_live.json gmarket_categories_cache.json
git commit -m "chore: daily sourcing radar auto-update"
git push origin main
if not "%VERCEL_TOKEN%"=="" (
  npx.cmd vercel --prod --token %VERCEL_TOKEN% --yes
) else (
  npx.cmd vercel --prod --yes
)
echo.
echo ========================================================
echo  완료! 이제 웹사이트에서 Ctrl+F5 새로고침하시면 오늘 데이터로 반영됩니다!
echo ========================================================
pause
