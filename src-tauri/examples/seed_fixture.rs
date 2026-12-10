//! 生成一个测试作品（角色 / 设定 / 大纲 / 两章正文），用于验证上下文包方案。
//!
//! 用法：cargo run --example seed_fixture -- <数据目录>
//! 数据目录会被当作「作品库根目录」，可直接用 TALEWEAVER_DATA_DIR 指给 TaleWeaver。
//!
//! 这是验证用的脚手架：不进发布产物、不参与打包。

use std::path::PathBuf;

use serde_json::{json, Value};
use taleweaver::store::{Project, ProjectType};

fn para(id: &str, text: &str) -> Value {
    json!({"id": id, "type": "paragraph", "content": [{"text": text}]})
}

fn document(doc_id: &str, lines: &[&str]) -> Value {
    let nodes: Vec<Value> = lines
        .iter()
        .enumerate()
        .map(|(i, text)| para(&format!("p{i}"), text))
        .collect();
    json!({"schema_version": 1, "document_id": doc_id, "nodes": nodes})
}

fn chapter_one() -> Vec<&'static str> {
    vec![
        "雾是从三点钟开始压过来的。沈砚把船缆绕上木桩的时候，手指已经冻得握不住绳头。",
        "老周的渡船停在斜对面，船篷下吊着一盏灯，火苗被雾挤成细线。他探出半个身子喊：“今晚灯塔没亮。”",
        "沈砚没接话。他抬头看北边，灯塔该在那儿，可雾把整座塔都吃了进去，只剩一点模糊的轮廓，像一块立在海里的碑。",
        "“灯油呢？”他问。",
        "“上个月换的那批蓝焰灯油，一桶都没少。”老周把缆绳啐了一口，“守塔的人也没少。可灯就是不亮。”",
        "沈砚沿着码头区往里走。雾在码头上落成一层薄水，靴子踩下去有轻微的吸附声。他在这片雾港长大，知道雾天最忌讳两件事：一是站在坡口的正中间，二是背对着灯塔。",
        "巡夜人小屋在灯塔区最里面，门虚掩着。屋里没有人，炉子还是温的，桌上一只粗陶碗，碗底沉着半口没喝完的汤。",
        "他蹲下去看地上的痕迹。脚印从门口进来，绕过桌子，停在北墙。北墙上挂着一张港区图，图上用炭笔圈了三个点：旧船坞、北堤、灯塔塔基。",
        "圈痕很新。沈砚用拇指蹭了一下，炭粉蹭到了指腹上。",
        "门外传来一声很轻的金属碰响，像有人把钥匙掉在了地上，又立刻捡走了。",
        "他吹熄了灯。",
        "雾从门缝里挤进来，把他脚边的地面舔成灰色。他数着自己的呼吸，数到第十一下，那串脚步声才从门口挪开，往灯塔的方向去了。",
    ]
}

fn chapter_two() -> Vec<&'static str> {
    vec![
        "灯塔底下有一圈碎石子，踩上去藏不住声音。沈砚绕到塔基的背面，才看见白鹭。",
        "她蹲在铁门边，正用一根发簪挑锁孔。听见脚步，她头也不回：“你来晚了。灯是我关的。”",
        "“理由。”",
        "“塔基下面有东西在响。”白鹭站起来，把发簪别回头发里，“不是风。风不会按三下一停的节奏响。”",
        "沈砚蹲下去，把耳朵贴在铁门上。塔基里传来闷闷的、隔着水一样的敲击声——三下，停，两下，停。",
        "“蓝焰灯油烧起来是无烟的。”白鹭说，“如果塔里的人不想让人看见烟，最省事的办法就是熄灯，把东西从水道里运走。”",
        "“北堤分会。”沈砚说。",
        "白鹭看了他一眼，没否认。夜航会在雾港有三个分会，北堤是唯一一个靠水道的。",
        "他们从塔基旁的检修梯下去。梯子锈得厉害，每一级都在叫。下到第七级，沈砚闻到了灯油的味道——不是烧过的那种焦味，是生的、冷的、带一点甜的矿物味。",
        "水道尽头停着一条平底船，船上盖着油布。沈砚掀起一角，底下整整齐齐码着二十只木桶。",
        "“三十七桶。”白鹭在他身后说，“我数过两遍。”",
        "“差的十七桶去哪儿了？”",
        "“被问这个问题的上一任警长，现在在烬海。”",
        "沈砚把油布放回去，压平边角。他忽然想起巡夜人小屋墙上的三个圈：旧船坞、北堤、灯塔塔基。第一处是藏，第二处是走，第三处是入口。",
        "顶上传来脚步声，不止一个人。有人在铁门边停下，用钥匙开锁。",
        "白鹭一把按住他的手腕，力气大得不像她。她压低声音：“陈守夜今晚不该巡逻。”",
        "钥匙转了两圈，门开了。",
    ]
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let root = PathBuf::from(std::env::args().nth(1).expect("用法：seed_fixture <数据目录>"));
    std::fs::create_dir_all(&root)?;

    // 已存在同名作品就先删掉，保证可重复跑
    if let Ok(list) = taleweaver::store::list(&root) {
        for project in list {
            let value = serde_json::to_value(&project)?;
            if value["title"].as_str() == Some("雾港灯语") {
                taleweaver::store::delete_project(&root, &project.id)?;
            }
        }
    }

    let summary = taleweaver::store::create_with(
        &root,
        ProjectType::Novel,
        "雾港灯语".to_owned(),
        &json!({"author": "测试数据", "status": "挖坑中"}),
    )?;
    let mut project = Project::open(&root, &summary.id)?;

    let details = project.details()?;
    let documents = details["documents"].as_array().cloned().unwrap_or_default();
    let groups = details["groups"].as_array().cloned().unwrap_or_default();
    let first_id = documents[0]["id"].as_str().expect("首篇 id").to_owned();
    let group_id = documents[0]["group_id"].as_str().map(str::to_owned);
    let group_title = groups
        .first()
        .and_then(|g| g["title"].as_str())
        .unwrap_or("第一卷")
        .to_owned();

    project.update_document(&first_id, "第一章-雾夜靠岸", group_id.as_deref())?;
    let second = project.add_document("第二章-塔基之下".to_owned(), group_id.as_deref())?;

    for (id, lines) in [(&first_id, chapter_one()), (&second.id, chapter_two())] {
        let work = project.working(id)?;
        // operation 是幂等编号，必须每章唯一（同一编号对应不同内容会报 OperationConflict）
        let operation = format!("seed-{id}");
        project.save(id, work.generation, &operation, &document(id, &lines))?;
    }

    let chapter_one_outline = "<p>① 沈砚凌晨靠岸，老周告诉他灯塔今晚没亮</p>\
        <p>② 沈砚回巡夜人小屋，人不在、炉子还温，墙上港区图被炭笔圈了三个点：旧船坞、北堤、灯塔塔基</p>\
        <p>③ 门外有人碰响钥匙，脚步声往灯塔方向去了</p>";
    let chapter_two_outline = "<p>① 沈砚在灯塔塔基遇到白鹭，白鹭承认灯是她关的，理由是塔基里有规律敲击声</p>\
        <p>② 两人从检修梯下到水道，发现平底船上的灯油桶，数目与登记对不上</p>\
        <p>③ 水道口传来脚步声，白鹭说陈守夜今晚不该巡逻，铁门被打开了</p>";

    let planning = json!({
        "characterCategories": [
            {"id": "cc-main", "name": "主要人物", "color": "#4E8FA3", "highlight": true},
            {"id": "cc-side", "name": "次要人物", "color": "#8A6FA3", "highlight": false}
        ],
        "characters": [
            {
                "id": "role-shenyan", "name": "沈砚", "categoryId": "cc-main",
                "aliases": [{"text": "沈先生", "type": "敬称"}],
                "bio": "雾港土生土长的守夜人，父亲死于十年前的塌桥事故。",
                "fields": {
                    "背景": "旧船坞守夜人出身，替人验过三次船难。",
                    "性格": "寡言，习惯先蹲下看地面再看人。",
                    "外貌": "左手虎口有一道旧疤，常年穿一件洗白的灰外套。"
                }
            },
            {
                "id": "role-bailu", "name": "白鹭", "categoryId": "cc-main",
                "aliases": [{"text": "阿鹭", "type": "昵称"}],
                "bio": "身份不明的线人，开锁手法比警署的人还好。",
                "fields": {
                    "背景": "自称在烬海的渔船上长大，从不肯说哪条船。",
                    "性格": "说话直，先动手后解释。"
                }
            },
            {
                "id": "role-laozhou", "name": "老周", "categoryId": "cc-side",
                "aliases": [{"text": "周伯", "type": "称呼"}],
                "bio": "",
                "fields": {"背景": "渡了三十年船的老船夫，港区的活地图。"}
            },
            {
                "id": "role-chenshouye", "name": "陈守夜", "categoryId": "cc-side",
                "aliases": [],
                "bio": "",
                "fields": {
                    "背景": "雾港警署的警长，管灯塔区的巡逻。",
                    "性格": "按点巡逻，从不早到也从不迟到。"
                }
            },
            {
                "id": "role-guxue", "name": "顾雪", "categoryId": "cc-side",
                "aliases": [],
                "bio": "",
                "fields": {"背景": "夜航会北堤分会的账房，出事时总不在场。"}
            }
        ],
        "settingCategories": [
            {"id": "sc-place", "name": "地点", "highlight": true},
            {"id": "sc-item", "name": "物品", "highlight": true},
            {"id": "sc-org", "name": "组织", "highlight": false}
        ],
        "settings": [
            {
                "id": "set-wugang", "name": "雾港", "categoryId": "sc-place",
                "content": "常年起雾的海港，一年有两百天见不到太阳。雾天的禁忌：不站坡口正中，不背对灯塔。",
                "children": [
                    {
                        "id": "set-dengtai", "name": "灯塔区", "categoryId": "sc-place",
                        "content": "港区最北，地势最高。灯塔被炸过三次，现在的塔基是第三次重建的。",
                        "children": [
                            {
                                "id": "set-xiaowu", "name": "巡夜人小屋", "categoryId": "sc-place",
                                "content": "沈砚的住处，屋里有一张用炭笔圈过三个点的港区图。"
                            },
                            {
                                "id": "set-taji", "name": "灯塔塔基", "categoryId": "sc-place",
                                "content": "塔基下有一条废弃水道，通往北堤，铁门一把旧锁。",
                                "children": [
                                    {
                                        "id": "set-shuidao", "name": "塔基水道", "categoryId": "sc-place",
                                        "content": "半人高的排水道，涨潮时没腰。灯油从这里运走不留痕迹。"
                                    }
                                ]
                            }
                        ]
                    },
                    {
                        "id": "set-matou", "name": "码头区", "categoryId": "sc-place",
                        "content": "渡船靠岸的地方，雾天落地成薄水层，靴子踩下去有声。"
                    }
                ]
            },
            {
                "id": "set-dengyou", "name": "蓝焰灯油", "categoryId": "sc-item",
                "content": "灯塔专用灯油，烧起来无烟、焰色偏蓝。常规备量二十桶，账上登记三十七桶。",
                "children": [
                    {
                        "id": "set-fangzi", "name": "蓝焰灯油配方", "categoryId": "sc-item",
                        "content": "矿物油掺一种冷甜的树脂，味道发甜，生的比烧过的更刺鼻。"
                    }
                ]
            },
            {
                "id": "set-yehang", "name": "夜航会", "categoryId": "sc-org",
                "content": "跑私货的老组织，三个分会都在港区。从不明着动手。",
                "children": [
                    {
                        "id": "set-beidi", "name": "北堤分会", "categoryId": "sc-org",
                        "content": "三个分会里唯一靠水道的，进出都走塔基水道。"
                    }
                ]
            },
            {
                "id": "set-jinhai", "name": "烬海", "categoryId": "sc-place",
                "content": "港外那片不结冰的海，掉下去的人从不浮上来。"
            }
        ],
        "outline": {
            "total": "<p>雾港的灯塔连熄三夜。守夜人沈砚顺着墙上的三个炭圈往下查，牵出夜航会借塔基水道偷运灯油的旧案，也牵出十年前塌桥事故的真相。</p>",
            "groups": {
                group_id.clone().unwrap_or_else(|| "g1".into()): format!("<p>{group_title}：从「灯塔为什么不亮」切入，把读者拉进雾港的规矩与禁忌，结尾给出第一个具体异常（灯油账目对不上）。</p>")
            },
            "chapters": {
                first_id.clone(): chapter_one_outline,
                second.id.clone(): chapter_two_outline
            }
        }
    });

    let state = project.planning()?;
    let generation = state["generation"].as_i64().unwrap_or(0);
    project.update_planning(&json!({"generation": generation, "content": planning}))?;

    let after = project.planning()?;
    let content = &after["content"];
    println!("作品 id: {}", summary.id);
    println!("数据目录: {}", root.display());
    println!("章一 id: {first_id}");
    println!("章二 id: {}", second.id);
    println!(
        "角色 {} / 设定顶层 {} / 章纲 {}",
        content["characters"].as_array().map_or(0, Vec::len),
        content["settings"].as_array().map_or(0, Vec::len),
        content["outline"]["chapters"].as_object().map_or(0, serde_json::Map::len),
    );
    Ok(())
}
