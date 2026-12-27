# AI Canvas Tauri

[简体中文](README.md) · [English](README.en.md) · [日本語](README.ja.md) · **한국어**

<p align="center">
  <img src="public/icons.svg" alt="AI Canvas Tauri Icon" width="140" height="140" />
</p>

> **Tauri 2 + React 19 + React Flow 12** 기반의 로컬 우선 AI 멀티모달 캔버스 및 대화형 에이전트 데스크톱 애플리케이션.

AI Canvas Tauri는 텍스트, 이미지, 비디오, 오디오, 프레임 단위 애니메이션, Markdown, 샷 리스트, 360° 파노라마, 손글씨 노트를 연결 가능한 캔버스 노드로 구성합니다. 하나의 프로젝트 안에서 생성 파이프라인을 구성하고, 캐릭터 라이브러리와 로컬 에셋을 관리하고, ComfyUI 워크플로를 실행하고, 대화형 어시스턴트로 캔버스를 조회·수정하고, 미디어를 생성하고, 읽기 전용 하위 에이전트를 파견하고, 허가된 파일을 읽고, 프로젝트 메모리를 축적할 수 있습니다. 프로젝트는 시리즈와 에피소드로 나눌 수 있으며, 숏폼 드라마의 각 회차는 하나의 캔버스를 갖고 캐릭터 라이브러리와 에셋은 시리즈 전체에서 공유합니다.

![Version](https://img.shields.io/badge/version-0.12.2-6366f1)
![Tauri](https://img.shields.io/badge/Tauri-2-24c8db)
![React](https://img.shields.io/badge/React-19-61dafb)
![React Flow](https://img.shields.io/badge/React_Flow-12-ff0072)
![TypeScript](https://img.shields.io/badge/TypeScript-6-3178c6)
![License](https://img.shields.io/badge/license-source--available-f59e0b)

**[온라인 체험](https://tenney95.github.io/AI-Canvas-tauri/) · [데스크톱 다운로드](https://github.com/tenney95/AI-Canvas-tauri/releases) · [Afdian 후원](https://ifdian.net/a/AI-Canvas) · [개발 참여](#공동-개발자)**

**온라인 체험:** <https://tenney95.github.io/AI-Canvas-tauri/> (첫 화면에서 바로 사용 가능, 데모 캔버스 내장)

**다운로드:** <https://github.com/tenney95/AI-Canvas-tauri/releases> (데스크톱 설치 패키지)

[온라인 체험](https://tenney95.github.io/AI-Canvas-tauri/) · [다운로드](https://github.com/tenney95/AI-Canvas-tauri/releases) · [후원](#후원) · [개발 참여](#공동-개발자) · [주요 기능](#주요-기능) · [빠른 시작](#빠른-시작) · [문서](#문서) · [라이선스](#라이선스)

> 웹 버전은 캔버스와 인터페이스 체험에 적합합니다. 파일 시스템, 자격 증명 저장소, 독립 창, 3D 디렉터 데스크, 로컬 모델 등은 Tauri 데스크톱 환경에 의존합니다. 완전한 체험을 원하시면 아래 단계에 따라 데스크톱 앱을 실행하세요.

## 화면 미리보기

![AI Canvas Tauri Screenshot](public/screenshot.png)

## 후원

### 개인 후원

AI Canvas Tauri가 도움이 되었다면 [Afdian (爱发电)](https://ifdian.net/a/AI-Canvas)에서 프로젝트를 후원하실 수 있습니다. 후원은 자율적으로, 무리가 없는 범위에서 해 주세요. 피드백, Star, 공유, 코드 기여도 모두 소중한 응원입니다. 자세한 소개는 [상단 고정 게시글](https://ifdian.net/p/172129e4e27a11f1b27452540025c377)을 참고해 주세요.

저는 후원 수입의 대부분을 따로 마련해 우수한 코드 기여자들과 나누고, 개발에 진지하게 참여하는 분들도 프로젝트 성장에 따른 수익을 함께 누릴 수 있도록 하겠습니다. 구체적인 선정 및 배분 방식은 추후 공개하겠습니다.

### 프로젝트 후원사

<table>
  <tr>
    <td align="center" width="140">
      <a href="https://www.runninghub.ai/call-api?source=github"><img src="doc/images/sponsors/runninghub-logo.png" alt="RunningHub API" width="80" height="80"></a><br>
      <a href="https://www.runninghub.ai/call-api?source=github"><strong>RunningHub API</strong></a>
    </td>
    <td>
      <strong>이 프로젝트를 지원해 주시는 <a href="https://www.runninghub.ai/call-api?source=github">RunningHub API</a>에 감사드립니다!</strong>
      <ul>
        <li>Seedance, Kling, MiniMax, Nano Banana, Veo 등 <strong>400개 이상의 모델과 8,000개 이상의 버전</strong>을 제공하며 국제 버전 모델도 이용할 수 있습니다.</li>
        <li><strong>높은 동시 처리 성능과 사용량 기반 요금제</strong>를 지원합니다. Seedance 온라인 도구는 <strong>초당 0.21위안부터</strong> 이용할 수 있습니다.</li>
        <li><strong>대본부터 완성 영상까지</strong> 무한 캔버스, ComfyUI, AI 에이전트 등 온라인 도구로 제작할 수 있습니다.</li>
        <li><strong>하나의 플랫폼</strong>에서 LLM, 멀티모달, 워크플로 API와 AI 앱을 이용할 수 있습니다.</li>
      </ul>
      <a href="https://www.runninghub.ai/call-api?source=github">모델 및 API 살펴보기</a> · 할인과 무료 API 테스트는 <a href="mailto:zhenyuedong@haima.me">zhenyuedong@haima.me</a>로 문의해 주세요.<br>
      <sub>모델, 버전, 가격, 혜택과 이용 권한은 RunningHub 공식 정보 및 계정에 적용되는 조건을 따릅니다.</sub>
    </td>
  </tr>
  <tr>
    <td align="center" width="140">
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><img src="doc/images/sponsors/metasota-logo.png" alt="Meta Sota(秘塔科技)" width="120"></a><br>
      <a href="https://metaso.cn/minimax-h3/?s=tauri"><strong>Meta Sota</strong></a>
    </td>
    <td>
      <strong>MiniMax H3 동영상 생성 API｜Meta Sota(秘塔科技)</strong>
      <ul>
        <li><strong>GPU 8,000개</strong>를 기반으로 제공되는 서비스입니다. 768p는 <strong>초당 0.01위안</strong>부터, 1080p는 <strong>초당 0.016위안</strong>부터 이용할 수 있습니다.</li>
        <li>최대 <strong>30초</strong> 분량의 동영상을 한 번에 생성할 수 있으며 OpenAI 호환 API와 ComfyUI를 지원합니다. Meta Sota에 따르면 로컬에서 모델을 직접 운영하는 것보다 비용이 저렴합니다.</li>
        <li>【HappyWan】기간 한정 42% 할인!</li>
      </ul>
      <a href="https://metaso.cn/minimax-h3/?s=tauri">전용 링크로 가입</a>하면 무료 크레딧과 전용 할인 혜택을 받을 수 있습니다.
    </td>
  </tr>
</table>

## 주요 기능

| 기능 | 설명 |
| --- | --- |
| 프로젝트 폴더 | 폴더나 `project.aicproj`를 원래 위치에서 엽니다. 업데이트 전에는 백업하세요. 프로젝트를 옮길 때는 먼저 닫고 숨김 폴더 `.aicanvas`를 포함한 전체 폴더를 복사하세요. |
| [프로젝트 패키지](site/manual.html#project-upgrade) | v4 패키지만 가져올 수 있습니다. v1~v3 패키지는 원본을 보관하고 호환되는 이전 버전에서 사본을 변환한 뒤 가져오세요. |
| [Codex 텍스트 모델](site/manual.html#assistant-external) | 로컬 Codex와 텍스트로 대화하고 같은 대화에서 모델을 바꿀 수 있습니다. 텍스트 노드나 대본 작업대에서 선택하거나 프로젝트 기본 텍스트 모델로 지정할 수 있습니다. 직접 대화에서는 캔버스 도구를 호출할 수 없습니다. |
| [AI 영화 애니메이션](site/manual.html#cinema-workflow) | 디렉터 노드에서 로컬 예제를 열거나 글로 편집 가능한 3D 장면을 생성합니다. 부품별 변경 전후를 비교하고 스테레오 음향이 포함된 MP4로 내보낼 수 있습니다. 로컬 Blender의 Cycles 렌더링도 선택할 수 있습니다. |
| [3D 모델과 카메라](site/manual.html#model-studio) | GLB를 불러와 카메라 위치를 저장하고, 렌더링한 이미지를 이미지나 동영상 생성에 참고 자료로 사용할 수 있습니다. 실험 단계인 클라우드 모델링은 요금이 발생할 수 있습니다. |
| Antigravity 어시스턴트 | 로컬 `agy`로 Antigravity ACP에 연결해 텍스트로 대화하거나 여러 모델로 구성된 팀에서 역할을 지정할 수 있습니다. |
| 멀티모달 캔버스 | 텍스트, 이미지, 비디오, 오디오, 애니메이션, Markdown, 샷 리스트, 파노라마, 디렉터와 캔버스 노트를 노드로 연결합니다. Markdown 노드를 선택하면 텍스트 도구 모음에서 빠른 명령을 실행하거나 격자형 스토리보드를 생성할 수 있습니다. |
| [웹 미리보기](site/manual.html#web-preview) | 루트에 `index.html`이 있는 정적 사이트를 프로젝트에 저장하거나 삽입을 허용하는 공개 HTTPS 페이지를 미리 봅니다. 프로젝트를 다시 열면 미리보기를 직접 시작하세요. |
| 여러 이미지 편집과 AI 레이어 분리 | Nano Banana 3로 선택한 이미지의 배경과 인물 등을 레이어로 분리합니다. 위치와 순서를 조정하고 버튼을 길게 눌러 원본과 비교한 뒤 새 이미지로 합성할 수 있습니다. |
| Windows에서 웹 이미지 끌어놓기 | 지원되는 이미지를 브라우저에서 메인 캔버스의 빈 공간에 놓으면 이미지 노드가 생성됩니다. 이미지를 복사해 붙여넣거나 저장한 파일을 끌어올 수도 있습니다. |
| 그룹 접기·펼치기 간격 | 그룹 머리글을 두 번 눌러 접고 폴더를 두 번 눌러 펼칩니다. 같은 줄 오른쪽 내용이 함께 이동하며 기존 간격과 수동 이동을 유지합니다. |
| 프레임 애니메이션 편집 및 내보내기 | Sprite Sheet를 가져오거나 생성하고 프레임과 재생 효과를 편집한 뒤 GIF, PNG 시퀀스 또는 아틀라스로 내보냅니다. |
| AI 및 워크플로 | 클라우드·사용자 지정 모델, ImagineArt, CCC, LibAPI의 텍스트·이미지·비디오·오디오 모델, 여러 ComfyUI 서버, RunningHub, 범용 워크플로 API, Dreamina와 로컬 ONNX 모델을 연결합니다. |
| 워크플로 매개변수 | 로컬 ComfyUI와 RunningHub가 같은 설정 팝오버를 사용하며 실제 정의에 따라 비율·해상도·스텝·스케줄러를 편집합니다. `C#` 노드 ID와 판별된 프롬프트 용도를 표시하고 기본 본문과 참조 소재는 노드 입력창을 사용합니다. 로컬 ComfyUI에서는 워크플로별로 표시할 매개변수를 선택할 수 있습니다. 숨긴 매개변수의 값은 각 노드에 그대로 유지됩니다. |
| 클라우드 워크플로 입력 참조 | RunningHub 워크플로나 AI 앱을 선택한 뒤 `@`의 ComfyUI 탭에서 유형·이름·원래 노드 ID로 입력 대상을 선택합니다. RefMod 역할 목록은 로컬 ComfyUI에서만 사용할 수 있습니다. |
| 시드와 다운로드 복구 | 숫자 시드의 무작위·고정 모드를 선택하고 새 빈 노드에 최근 워크플로와 크기를 재사용합니다. 출력 기록에서 원래 작업의 다운로드를 다시 시도할 수 있으며 Windows 중첩 소재 경로와 내보내기 오류 위치 표시를 수정했습니다. |
| 프리셋 실행 및 공유 | 원본 입력 또는 이전 단계 결과를 참조하고, 고급 단계를 순차적으로 또는 의존성에 따라 병렬 실행합니다. JSON 복사·내보내기·가져오기로 독립된 프리셋을 공유할 수 있습니다. |
| 비디오 매개변수 유지 | 비디오 모델을 바꿔도 선택한 비율과 호환되는 해상도·프레임 속도·길이·오디오 설정을 유지합니다. 생성 전에 선택 모델의 제한을 확인하세요. |
| Metaso 비디오 요금 및 참조 자료 | 비디오 노드에서 MiniMax H3와 Seedance의 공식 예상 크레딧과 위안화 참고 가격을 확인합니다. Seedance 2.0 Mini의 일반 참조용 로컬 이미지와 오디오는 선택한 Metaso 연결로 업로드할 수 있습니다. |
| 쇼트 촬영 설정과 H3 프롬프트 다듬기 | 대본에서 생성한 쇼트 목록에 촬영 설정과 소재 참조를 추가합니다. 비디오 노드는 길이와 참조에 맞는 H3 형식을 선택하고 제출 시 현재 촬영 설정을 사용합니다. |
| 동영상 복제 | 기본 깊이 처리를 지원하는 Windows 버전에서 원본 동영상 방향에 맞는 깊이 모델을 다운로드하거나 설정된 ReShot을 사용할 수 있습니다. 구간별 노드와 프롬프트를 확인한 후 직접 생성하세요. |
| 사용자 플러그인 | 로컬 파일, 마켓 또는 GitHub Release에서 플러그인을 설치해 도구·노드·화면을 확장합니다. JavaScript는 제한된 환경에서, 신뢰하는 Python 플러그인은 현재 사용자 권한으로 실행합니다. |
| 대본과 원문 집필 | 기본 창이나 독립 작업대에서 개요·회차 대본·원문을 편집하고 탭에 맞는 도구를 사용합니다. 원문은 일반 텍스트 입력창을 사용하며 AI 도입부·이어쓰기·다듬기 결과는 후보를 검토하고 채택한 뒤 직접 저장합니다. 원문과 회차 대본은 프로젝트의 `manuscripts` 폴더에 TXT로 저장합니다. |
| [시리즈 전체 소재 추출](site/manual.html#script-asset-extraction) | 시리즈 사이드바에 전체 대본을 저장하고 회차를 선택한 뒤 해당 회차의 대본 탭을 여세요. 오른쪽에서 전체 대본의 인물, 장소, 소품을 추출하고 검토한 항목만 라이브러리에 추가하세요. 회차별 목록에는 따로 연결합니다. |
| 스토리 관계도 | 인물·사건·복선과 관계를 원문 근거와 함께 관계도·시간순·목록으로 정리합니다. AI 추출 결과는 미리 보고 확인한 뒤 관계도에 추가합니다. |
| 내장 비디오 편집 | 독립 편집기에서 여러 트랙, 클립, 전환, 자막, 스티커와 볼륨을 편집합니다. 비디오 내보내기와 MCP 제어를 지원합니다. |
| 대화형 에이전트와 창작 협업 | 어시스턴트와 대본 작업대가 필요에 따라 허가된 에이전트와 Skill을 선택하며 다중 모델 팀과 검토 가능한 결과를 지원합니다. 작업대 상단의 Agent 협업에서 실행 방식·구성원·모델·작업 권한을 함께 설정하고 기존 Plan/B/C·프로젝트 메모리·읽기 전용 하위 에이전트 제한을 따릅니다. |
| 어시스턴트 창과 최근 Skill | 대화별 초안을 전달하며 창 종료 실패 시 편집을 복구합니다. 노드의 `/` 메뉴는 최근 업로드·패키지의 유효 Skill을 최대 5개 표시하고 기본·독립 어시스턴트의 선택도 같은 기록을 갱신합니다. 선택하면 참조만 삽입하며 생성을 시작하지 않습니다. |
| AI 앱 노드 | Agent 또는 MCP로 대화형 앱을 생성합니다. 연결된 캔버스 에셋만 사용해 읽기 전용 작업을 실행하고 결과를 저장할 수 있습니다. |
| 프로젝트 에셋 클라우드 동기화 | S3 호환 저장소의 공유 프로젝트에 연결해 미디어, 인물, 장면, 소품과 관련 정보를 미리 보고 수동 동기화합니다. 클라우드만 비우거나 삭제해도 로컬 에셋은 유지되며 글로벌 에셋과 자동 동기화는 포함되지 않습니다. |
| 만상 API 그룹 | 그룹별 독립 연결과 API 키를 관리하고 지원되는 텍스트·이미지·비디오 모델을 선택합니다. |
| 캐릭터 및 창작 에셋 | 프로젝트와 글로벌의 캐릭터·장면·소품·무기를 관리합니다. 캐릭터에 음성·동작과 같은 라이브러리의 여러 무기를 연결하고, 에셋 패키지·복사·프로젝트 클라우드 동기화에서도 연결을 유지합니다. 여러 참조 이미지와 이미지별 정확한 참조를 지원합니다. |
| [MCP 외부 제어](site/manual.html#mcp-inbound) | 기본적으로 꺼져 있습니다. 같은 컴퓨터에서는 stdio를 권장하며 평문 HTTP는 신뢰할 수 있는 네트워크에서만 사용하세요. 토큰을 가진 클라이언트는 프로젝트를 변경하고 유료 모델을 호출할 수 있습니다. |
| 로컬 저장 | 프로젝트와 미디어를 로컬에 저장하고 API 키는 별도 저장소에서 관리합니다. 저장 폴더 응답 시간 초과, 디스크 쓰기 실패, 다운로드 중단을 구분해 표시합니다. 파일 사용량과 앱 데이터 할당량을 구분하며 새 프로젝트와 기존 프로젝트의 미참조 일반 원본을 확인·재검사한 뒤 정리합니다. 새 프로젝트의 불변 미디어, 가져오기 영역과 미완료 작업 범위는 보호합니다. |
| 이미지 무손실 압축 | 이미지 노드에서 PNG / JPEG를 무손실 압축합니다. 용량이 줄어들 때만 별도 사본을 만들고 원본 이미지는 유지합니다. |
| 시리즈 및 회차 | 각 회차는 독립 캔버스를 사용하고 캐릭터, 프로젝트 메모리와 에셋은 시리즈 전체에서 공유합니다. AI로 회차 캐릭터·소품 목록을 추출한 뒤 확인하여 라이브러리에 추가하거나 연결할 수 있습니다. |
| 에셋 라이브러리 및 편집 | 소재·프롬프트·태그·텍스트·Markdown의 미리보기와 편집, 이미지 프롬프트 일괄 추출을 지원합니다. 창작 에셋 다중 선택, 프로젝트와 글로벌 간 복사, 에셋 패키지 가져오기·내보내기, 사용 위치 조회, 누락된 파일 재연결과 누락 기록 정리를 제공합니다. 기록 정리는 되돌릴 수 없지만 디스크 파일은 삭제하지 않습니다. |
| 다국어 인터페이스 | 중국어 간체·영어·일본어·한국어를 지원하며, 표시 언어를 바꿔도 사용자 콘텐츠와 편집 중인 초안을 유지합니다. |
| 3D 디렉터 | 경량 디렉터, Blender 편집과 AI 샷 프리비즈로 장면을 구성하고 샷을 미리 보며 비디오를 출력합니다. **AI 세트 제작**에서 공간 배치와 소품을 글로 설명하고 화이트 모델을 미리 본 뒤 Blender로 가져올 수 있습니다. |
| 외관 사용자 지정 | 외관 프리셋으로 페이지, 캔버스, 노드와 연결선을 통일합니다. 사용자 테마 생성과 프리셋 가져오기·내보내기를 지원합니다. |
| Windows 유리 테두리 | 설정 → 외관에서 창 테두리 재질을 별도로 선택할 수 있습니다. 실시간 굴절은 창 가장자리 주변의 바탕 화면을 기기에서만 처리하며 저장하거나 업로드하지 않습니다. 반투명 유리를 선택하면 다시 시작해도 실시간 굴절이 꺼진 상태로 유지됩니다. |
| 비디오 배치 및 사용량 | 비디오 생성 작업을 일괄 관리하고 Volcengine Ark 이미지·비디오 노드의 로컬 사용량 보고서를 내보냅니다. 사용량 추정치는 공식 청구서가 아닙니다. |

사용 가능한 기능은 데스크톱 앱 버전에 따라 다릅니다. 조작 방법은 [사용 설명서](site/manual.html), 개발·통합 자료는 [모듈 안내](doc/文档导航.md) (모두 중국어)를 참고하세요.

## 기술 스택

| 기술 | 용도 |
| --- | --- |
| [Tauri 2](https://tauri.app/) + Rust | 데스크톱 셸, 창, 파일, 업데이트, 로컬 모델 및 시스템 기능 |
| [React 19](https://react.dev/) + TypeScript 6 | UI, 도메인 타입 및 엄격한 타입 검사 |
| [React Flow 12](https://reactflow.dev/) | 노드 캔버스, 연결 및 뷰 제어 |
| [Zustand 5](https://zustand.docs.pmnd.rs/) | 슬라이스 기반 전역 상태 관리 |
| [Tailwind CSS 3](https://tailwindcss.com/) | 컴포넌트 스타일 및 `canvas-*` 디자인 토큰 |
| [Vitest](https://vitest.dev/) | 자동화 테스트 |
| SQLite | 데스크톱 프로젝트, 캔버스, 영상 편집 및 프로젝트 대화 |
| IndexedDB | 로컬 설정과 앱 공용 데이터 |

## 빠른 시작

### 환경 요구사항

- Node.js: Vite 8 실행 요건 충족, 현재 LTS 권장
- npm
- Rust stable 툴체인
- **Blender 편집**은 Windows x86_64 또는 macOS Intel/Apple Silicon에서 Blender 4.5 / 5.0 / 5.1 / 5.2 / 5.3 안정판을 지원합니다. 경량 디렉터에는 Blender가 필요하지 않습니다.
- **AI 세트 제작**을 사용할 때만 공식 [Sculta CLI 0.4.7](https://github.com/wrong-nebula/sculta/releases/tag/v0.4.7)을 별도로 설치하세요. 생성 시 텍스트 모델 사용료가 발생할 수 있습니다.
- 플랫폼별 [Tauri 시스템 종속성](https://v2.tauri.app/start/prerequisites/)

Windows 빌드에는 Visual Studio Build Tools 2022와 "C++를 사용한 데스크톱 개발" 워크로드가 추가로 필요합니다.

### 의존성 설치

```bash
npm install
```

### 개발 환경 실행

```bash
# 웹 프론트엔드만 실행, 기본적으로 http://localhost:1420 접속
npm run dev

# 전체 Tauri 데스크톱 앱 실행
npm run tauri dev
```

웹 모드는 UI 개발에 적합합니다. 네이티브 대화상자, 로컬 파일 도구, 독립 창, 로컬 모델, 3D 디렉터 데스크 등은 Tauri 데스크톱 환경이 필요합니다.

### 검사 및 빌드

```bash
# TypeScript 타입 검사
npm run typecheck

# ESLint 검사
npm run lint

# 단위 테스트 (Vitest)
npm run test

# lint + 타입 검사 + 테스트
npm run check

# 프론트엔드 프로덕션 빌드
npm run build

# 데스크톱 앱 빌드
npm run tauri build
```

## 문서

- [사용 설명서 (중국어)](site/manual.html)
- [모듈 문서 안내 (중국어)](doc/文档导航.md)
- [개발 가이드](doc/开发指南.md): 환경, 명령어, 디렉터리, 개발 규약, 디버깅, FAQ (중국어)
- [아키텍처 설명](doc/架构说明.md): 핵심 모듈, 데이터 흐름, 보안 경계, 성능 설계 (중국어)
- [플러그인 개발 규약 (중국어)](doc/插件开发规范.md): Manifest, JavaScript/Python, 노드, UI, 권한 및 릴리스
- [ComfyUI 워크플로 통합 설명](doc/ComfyUI工作流集成说明.md): 가져오기, IO 노드 감지, 콘텐츠·파라미터 주입, 결과 회수 (중국어)
- [대화형 캔버스 어시스턴트 기능 방안](doc/对话式画布助手-功能方案.md)
- [대화형 어시스턴트 에이전트 역량 구현 방안](doc/对话助手-Agent能力实施方案.md)
- [패키징 및 릴리스 절차](doc/打包与发版流程.md)

장기적인 엔지니어링 경계는 저장소의 [AGENTS.md](AGENTS.md)를 따르며, 아키텍처 결정 기록은 [`doc/adr/`](doc/adr/)에 있습니다.

## 라이선스

본 프로젝트는 **AI Canvas Tauri Source-Available License**에 따라 제공됩니다. 전체 조항은 [LICENSE](LICENSE)를 참고하세요.

학습, 연구, 내부 사용, 수정 및 통합 사용이 허용됩니다. 무단 스킨 판매, 화이트라벨 배포, 소스 코드 재판매, 상업적 재배포 및 본 프로젝트를 동종 제품으로 상업화하는 것은 금지됩니다.

본 프로젝트는 OSI 정의상 오픈소스가 아닙니다. 상업용 라이선스가 필요하시면 저작권자에게 문의하세요.

### 타사 소재

캔버스 노트의 툴바 및 속성 패널 시각 디자인은 [Excalidraw](https://github.com/excalidraw/excalidraw)를 참고했습니다. 라이선스는 [doc/licenses/excalidraw-MIT.txt](doc/licenses/excalidraw-MIT.txt)를 참고하세요.

## 연락처

Discord: [AI Canvas 커뮤니티 참여](https://discord.gg/wZ5Qqab78B)

개발 소통 QQ 그룹: 873354155

## 공동 개발자

함께 AI Canvas Tauri를 만들어 갈 개발자를 환영합니다. React / TypeScript, Tauri / Rust, 모델·워크플로 연동, 플러그인, 문서·번역 등 다양한 분야에서 참여하실 수 있습니다.

1. [개발 가이드](doc/开发指南.md)와 [모듈 문서 안내](doc/文档导航.md)를 읽어 주세요. 두 문서는 중국어로 제공됩니다.
2. 재현 가능한 문제는 [Issues](https://github.com/Tenney95/AI-Canvas-tauri/issues)에, 아이디어와 제안은 [Discussions](https://github.com/Tenney95/AI-Canvas-tauri/discussions)에 남겨 주세요. 큰 변경은 구현 전에 방향과 범위를 먼저 논의해 주세요.
3. 작은 변경부터 시작해 [Pull Request](https://github.com/Tenney95/AI-Canvas-tauri/pulls)에 해결하려는 문제, 변경 내용, 검증 방법과 실제 결과를 설명해 주세요.

우수한 코드 기여자와 후원 수입을 나누는 계획은 [후원 안내](#후원)를 참고해 주세요. 구체적인 선정 및 배분 방식은 추후 공개하겠습니다.

프로젝트에 기여해 주신 모든 분께 감사드립니다!

<p>
  <a href="https://github.com/zhurui0523" title="zhurui0523"><img src="https://images.weserv.nl/?url=github.com/zhurui0523.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="zhurui0523" /></a>
  <a href="https://github.com/stars-one" title="stars-one"><img src="https://images.weserv.nl/?url=github.com/stars-one.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="stars-one" /></a>
  <a href="https://github.com/luckcatlin2000" title="luckcatlin2000"><img src="https://images.weserv.nl/?url=github.com/luckcatlin2000.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="luckcatlin2000" /></a>
  <a href="https://github.com/Lazzz-y" title="Lazzz-y"><img src="https://images.weserv.nl/?url=github.com/Lazzz-y.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="Lazzz-y" /></a>
  <a href="https://github.com/lalanbv" title="lalanbv"><img src="https://images.weserv.nl/?url=github.com/lalanbv.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="lalanbv" /></a>
  <a href="https://github.com/xiaozangao" title="xiaozangao"><img src="https://images.weserv.nl/?url=github.com/xiaozangao.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="xiaozangao" /></a>
  <a href="https://github.com/orlova851986-debug" title="orlova851986-debug"><img src="https://images.weserv.nl/?url=github.com/orlova851986-debug.png&amp;w=128&amp;h=128&amp;fit=cover&amp;mask=circle" width="64" height="64" alt="orlova851986-debug" /></a>
</p>
