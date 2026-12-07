'use strict';
// Message fixtures for tests/message_test.js (T3.1).
//
// Derived from the real captures in ~/.oicq/capture (QQ 3.2.18-37012, Linux):
// the element shapes and the field names are copied from the traffic, every
// value that identifies a person, a chat, a file or a device is replaced with a
// placeholder. Unused sub-objects that the client always serialises empty are
// dropped — that is the only edit to the shape.
//
// elementType coverage mirrors the 5896-element census in runtime/message.js.
// `audio` (pttElement, 0 real samples) is intentionally absent.

module.exports = {
  "privateText": {
    "msgId": "7000000000000000101",
    "msgSeq": "165523",
    "msgRandom": "1",
    "chatType": 1,
    "sendType": 2,
    "peerUid": "u_PEER",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 1,
        "elementId": "",
        "textElement": {
          "content": "你好，这是一条文本",
          "atType": 0,
          "atUid": "0",
          "atTinyId": "0",
          "atNtUid": "",
          "subElementType": 0,
          "atChannelId": "0",
          "needNotify": 0
        }
      }
    ]
  },
  "groupText": {
    "msgId": "7000000000000000102",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 1,
        "elementId": "",
        "textElement": {
          "content": "你好，这是一条文本",
          "atType": 0,
          "atUid": "0",
          "atTinyId": "0",
          "atNtUid": "",
          "subElementType": 0,
          "atChannelId": "0",
          "needNotify": 0
        }
      }
    ]
  },
  "groupAt": {
    "msgId": "7000000000000000103",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 1,
        "elementId": "",
        "textElement": {
          "content": "@昵称",
          "atType": 2,
          "atUid": "10002",
          "atTinyId": "0",
          "atNtUid": "u_TARGET",
          "subElementType": 0,
          "atChannelId": "0",
          "needNotify": 0
        }
      },
      {
        "elementType": 1,
        "elementId": "",
        "textElement": {
          "content": " 上班好忙啊",
          "atType": 0,
          "atUid": "0",
          "atTinyId": "0",
          "atNtUid": "",
          "subElementType": 0,
          "atChannelId": "0",
          "needNotify": 0
        }
      }
    ]
  },
  "groupImage": {
    "msgId": "7000000000000000104",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 1,
    "peerUid": "200001",
    "senderUid": "u_SELF",
    "senderUin": "10001",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 2,
        "elementId": "",
        "picElement": {
          "picSubType": 0,
          "fileName": "a.jpg",
          "fileSize": "4096",
          "picWidth": 640,
          "picHeight": 480,
          "md5HexStr": "00000000000000000000000000000000",
          "fileUuid": "uuid-pic",
          "picType": 1000,
          "original": false
        }
      }
    ]
  },
  "reply": {
    "msgId": "7000000000000000105",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 7,
        "elementId": "",
        "replyElement": {
          "replayMsgId": "0",
          "replayMsgSeq": "999",
          "senderUid": "10002",
          "senderUidStr": "u_SOURCE",
          "replyMsgTime": "1796280810",
          "sourceMsgTextElems": [
            {
              "replyAbsElemType": 1,
              "textElemContent": "被引用的消息"
            }
          ]
        }
      },
      {
        "elementType": 1,
        "elementId": "",
        "textElement": {
          "content": "回复的内容",
          "atType": 0,
          "atUid": "0",
          "atTinyId": "0",
          "atNtUid": "",
          "subElementType": 0,
          "atChannelId": "0",
          "needNotify": 0
        }
      }
    ]
  },
  "grayTip": {
    "msgId": "7000000000000000106",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 8,
        "elementId": "",
        "grayTipElement": {
          "subElementType": 1,
          "revokeElement": {
            "operatorUid": "u_SENDER",
            "operatorNick": "昵称",
            "origMsgSenderUid": "u_SENDER",
            "origMsgSenderNick": "昵称",
            "isSelfOperate": true,
            "wording": ""
          }
        }
      }
    ]
  },
  "multiForward": {
    "msgId": "7000000000000000107",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 16,
        "elementId": "",
        "multiForwardMsgElement": {
          "xmlContent": "<msg serviceID=\"35\" brief=\"[聊天记录]\" m_fileName=\"forward-1\" m_resid=\"res-1\" tSum=\"3\"><item><title>示例聊天记录</title><title>甲: [图片]</title></item><summary>查看3条转发消息</summary></msg>"
        }
      }
    ]
  },
  "ark": {
    "msgId": "7000000000000000108",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 10,
        "elementId": "",
        "arkElement": {
          "bytesData": "{\"app\": \"com.tencent.miniapp_01\", \"prompt\": \"[QQ小程序]示例\", \"meta\": {\"detail_1\": {\"title\": \"示例标题\", \"desc\": \"示例描述\"}}}"
        }
      }
    ]
  },
  "marketFace": {
    "msgId": "7000000000000000109",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 11,
        "elementId": "",
        "marketFaceElement": {
          "itemType": 6,
          "faceName": "[好耶]",
          "emojiId": "emoji-id",
          "emojiPackageId": 1,
          "subType": 3,
          "imageWidth": 200,
          "imageHeight": 200
        }
      }
    ]
  },
  "video": {
    "msgId": "7000000000000000110",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 5,
        "elementId": "",
        "videoElement": {
          "fileName": "v.mp4",
          "fileSize": "8192",
          "videoMd5": "22222222222222222222222222222222",
          "fileTime": 12,
          "thumbWidth": 640,
          "thumbHeight": 360,
          "fileFormat": 0
        }
      }
    ]
  },
  "markdown": {
    "msgId": "7000000000000000111",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 14,
        "elementId": "",
        "markdownElement": {
          "content": "## 标题\n正文，[链接](mqqapi://aio/inlinecmd?command=x)"
        }
      }
    ]
  },
  "inlineKeyboard": {
    "msgId": "7000000000000000112",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 17,
        "elementId": "",
        "inlineKeyboardElement": {
          "rows": [
            {
              "buttons": [
                {
                  "id": "1",
                  "label": "按钮一"
                },
                {
                  "id": "2",
                  "label": "按钮二"
                }
              ]
            }
          ]
        }
      }
    ]
  },
  "face": {
    "msgId": "7000000000000000113",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 6,
        "elementId": "",
        "faceElement": {
          "faceIndex": 265,
          "faceText": "/辣眼睛",
          "faceType": 2
        }
      }
    ]
  },
  "file": {
    "msgId": "7000000000000000114",
    "msgSeq": "1000",
    "msgRandom": "1",
    "chatType": 2,
    "sendType": 2,
    "peerUid": "200001",
    "senderUid": "u_SENDER",
    "senderUin": "10002",
    "msgTime": "1796282000",
    "elements": [
      {
        "elementType": 3,
        "elementId": "",
        "fileElement": {
          "fileName": "b.jpg",
          "fileSize": "4096",
          "fileUuid": "uuid-file",
          "fileMd5": "",
          "file10MMd5": "11111111111111111111111111111111",
          "transferStatus": 1
        }
      }
    ]
  }
};
