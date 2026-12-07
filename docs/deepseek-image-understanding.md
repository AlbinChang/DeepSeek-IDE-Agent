# 图像理解

`deepseek-flash` 模型支持在文本之外输入图片，你可以让模型描述图片、识别截图中的文字、分析图表等。旧模型名 `deepseek-v4-flash-vision-exp` 仍可调用，但该模型已下线，其请求同样由最新的 Flash 模型承接。

支持的图片格式：**JPEG、PNG、GIF、WebP**。格式由文件实际内容判断，而非文件名或声明的 MIME 类型。

***

## 传入图片

共有三种方式向模型提供图片，均使用标准的 OpenAI 兼容对话补全格式，即 `content` 为一个块（block）数组，而非纯字符串。同样的三种方式也适用于 [Responses API](https://api-docs.deepseek.com/zh-cn/guides/responses_api.md#image-input)，图片以 `input_image` 内容块承载。

### 1. Base64 编码图片（内联）

将图片编码后以 `data:` URL 的形式直接嵌入请求。这是本地文件最简单的方式。编码后的数据会计入 **48 MiB** 请求体大小限制（见 [限制](#limits)）。

```python
import base64
from openai import OpenAI

client = OpenAI(api_key="<DeepSeek API Key>", base_url="https://api.deepseek.com")

with open("image.jpg", "rb") as f:
    b64 = base64.b64encode(f.read()).decode("utf-8")

response = client.chat.completions.create(
    model="deepseek-flash",
    messages=[
        {
            "role": "user",
            "content": [
                {"type": "text", "text": "这张图片里有什么？"},
                {
                    "type": "image_url",
                    "image_url": {"url": f"data:image/jpeg;base64,{b64}"},
                },
            ],
        },
    ],
)
print(response.choices[0].message.content)
```

```bash
curl https://api.deepseek.com/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <DeepSeek API Key>" \
  -d '{
    "model": "deepseek-flash",
    "messages": [
      {
        "role": "user",
        "content": [
          {"type": "text", "text": "这张图片里有什么？"},
          {"type": "image_url", "image_url": {"url": "data:image/jpeg;base64,<BASE64_DATA>"}}
        ]
      }
    ]
  }'
```


## 细节级别（Detail Level）

对于 `image_url` 输入，你可以选填 `detail` 字段来控制图片的处理方式：

| 取值         | 行为                                        |
| ---------- | ----------------------------------------- |
| `low`      | 推理前将图片缩放到 512×512。当不需要精细视觉细节时更快、更省 token。 |
| `high`     | 保留原图。（为兼容性提供，等价于 `original`。）             |
| `original` | 保留原图。                                     |
| `auto`     | 自动选择。当前等价于 `original`。                    |

```json
{
  "type": "image_url",
  "image_url": {"url": "https://example.com/image.jpg", "detail": "low"}
}
```

***


## Token 用量

图片会根据其尺寸换算成 token，并与文本 token 一起计费。

在进入模型前，每张图片都会被自动缩放：

- 总像素小于约 544×544 的图片会被保持长宽比放大；
- 更大的图片会被保持长宽比缩小，缩小后的总像素约相当于 **1300×1300** 的图片。

因此，每张图片消耗的 token 数存在上限（**1024** 个）：例如 2000×2000 和 5000×5000 的图片，经缩放后消耗的 token 数是相同的。单个请求包含多张图片时，每张图片独立按同一规则计算，不存在额外的计算方式。

如需估算具体尺寸图片的 token 消耗，请使用 [Token 与用量计算](https://api-docs.deepseek.com/zh-cn/quick_start/token_usage.md) 页面的图片 Token 计算器。

***

<a id="limits"></a>

## 限制

| 限制项                             | 数值                                                 |
| ------------------------------- | -------------------------------------------------- |
| 支持的格式                           | JPEG、PNG、GIF、WebP                                  |
| 外部 URL 长度                       | 8192 个字符                                           |
| 请求体大小                           | 48 MiB                                             |
| 单张图片文件大小上限（base64 / 外部 URL）     | 32 MiB                                             |
| 单张图片文件大小上限（Files API `file_id`） | 64 MiB                                             |
| 单个请求最大图片数                       | 600                                                |
| 单个请求图片总大小                       | 不含 `file_id` 图片最多 64 MiB；包含 `file_id` 图片最高 200 MiB |
| 图片最大尺寸                          | 单边最长 8192 像素；单个请求包含 15 张及以上图片时，降为单边最长 4096 像素      |

Files API 上传文件的存储与上传配额见 [Files API：限制](https://api-docs.deepseek.com/zh-cn/guides/files_api.md#limits)。

***

## 使用限制

- 图片可以出现在 `user`、`system` 和 `tool` 消息中。`assistant` 消息携带图片会返回 `400` 错误。

开启 [模型内容安全](https://api-docs.deepseek.com/zh-cn/guides/safety.md) 后，送入模型的图片会经过审核。图片未通过审核时，响应以拒答结束，并指出是哪些图片，见 [处理拒答](https://api-docs.deepseek.com/zh-cn/guides/safety.md#handling-refusals)。

***